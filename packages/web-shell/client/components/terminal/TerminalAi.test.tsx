/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import { I18nProvider } from '../../i18n';
import { terminalAi } from '../../i18n/terminal-ai';
import { Markdown } from '../messages/Markdown';
import { UserShellMessage } from '../messages/UserShellMessage';
import {
  TerminalTargets,
  TerminalPreview,
  isSafeTerminalCommand,
  normalizeTerminalCommand,
  resolveTerminalCommand,
  terminalAiComposer,
  useTerminalAi,
} from './TerminalAi';

const editor = {
  insertText: vi.fn(),
  getText: vi.fn(() => 'keep'),
  isShellMode: vi.fn(() => false),
  focus: vi.fn(),
  addTags: vi.fn(),
};
const composer = {
  scope: 'one',
  enabled: true,
  isCurrent: vi.fn(() => true),
  editor: { current: editor },
};
const termFocus = vi.fn();
const term = {
  getSelection: vi.fn(() => 'selected\r\nonly'),
  getSelectionPosition: vi.fn(() => ({ end: { y: 120 } })),
  buffer: { active: { viewportY: 100 } },
  rows: 24,
  onSelectionChange: () => ({ dispose: vi.fn() }),
  clearSelection: vi.fn(),
  focus: termFocus,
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

it('focuses the staged preview and dismisses it with Escape', () => {
  const dismiss = vi.fn();
  const bridge = { composer, cwd: '/a', command: 'ls', dismiss };
  render(<TerminalPreview bridge={bridge} term={term} fill={vi.fn()} />);
  const section = host.querySelector('section')!;
  expect(section.classList.contains('absolute')).toBe(true);
  expect(section.style.bottom).toBe('calc(var(--spacing) * 2)');
  expect(section.style.maxHeight).toBe('45%');
  const textarea = host.querySelector('textarea');
  expect(document.activeElement).toBe(textarea);
  act(() => {
    textarea!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(dismiss).toHaveBeenCalledOnce();
  expect(termFocus).toHaveBeenCalled();
});
it('ignores composing Escape in the staged preview', () => {
  const dismiss = vi.fn();
  render(
    <TerminalPreview
      bridge={{ composer, cwd: '/a', command: 'ls', dismiss }}
      term={term}
      fill={vi.fn()}
    />,
  );
  const composing = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    isComposing: true,
  });
  const webkit = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
  });
  Object.defineProperty(webkit, 'keyCode', { get: () => 229 });
  act(() => {
    host.querySelector('textarea')!.dispatchEvent(composing);
    host.querySelector('textarea')!.dispatchEvent(webkit);
  });
  expect(dismiss).not.toHaveBeenCalled();
});
it('fills the edited preview text and re-runs the safe gate', () => {
  const fill = vi.fn(() => true);
  const dismiss = vi.fn();
  const editCommand = vi.fn();
  render(
    <TerminalPreview
      bridge={{
        composer,
        cwd: '/a',
        command: 'echo test',
        dismiss,
        editCommand,
      }}
      term={term}
      fill={fill}
    />,
  );
  const textarea = host.querySelector('textarea')!;
  const setValue = (value: string) => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  };
  act(() => setValue('echo edited'));
  expect(editCommand).toHaveBeenCalledWith('echo edited');
  expect(textarea.value).toBe('echo edited');
  act(() => button('Fill without Enter').click());
  expect(fill).toHaveBeenCalledWith('echo edited');
  expect(dismiss).toHaveBeenCalledOnce();
  act(() => setValue('a\nb'));
  expect(button('Fill without Enter').disabled).toBe(true);
});
it('restores terminal focus on dismiss before the terminal connects', () => {
  const dismiss = vi.fn();
  const focusTerminal = vi.fn();
  const bridge = { composer, cwd: '/a', command: 'ls', dismiss };
  render(
    <TerminalPreview
      bridge={bridge}
      term={null}
      fill={vi.fn()}
      focusTerminal={focusTerminal}
    />,
  );
  act(() => {
    host
      .querySelector('textarea')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
  });
  expect(dismiss).toHaveBeenCalledOnce();
  expect(focusTerminal).toHaveBeenCalledOnce();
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
it('fills a staged command while the chat composer is temporarily unavailable', () => {
  const fill = vi.fn(() => true);
  const dismiss = vi.fn();
  render(
    <TerminalPreview
      bridge={{
        composer: { ...composer, enabled: false },
        cwd: '/a',
        command: 'echo test',
        dismiss,
      }}
      term={term}
      fill={fill}
    />,
  );
  button('Fill without Enter').click();
  expect(fill).toHaveBeenCalledWith('echo test');
  expect(dismiss).toHaveBeenCalledOnce();
});
it('keeps terminal AI copy complete and non-empty for every locale', () => {
  expect(terminalAi.en['terminal.ai.clip']).toContain('UTF-16');
  const keys = Object.keys(terminalAi.en).sort();
  for (const [language, messages] of Object.entries(terminalAi)) {
    expect({ language, keys: Object.keys(messages).sort() }).toEqual({
      language,
      keys,
    });
    expect({
      language,
      empty: Object.entries(messages).filter(
        ([, value]) => value.trim().length === 0,
      ),
    }).toEqual({ language, empty: [] });
  }
});
it('hands focus from the target menu to the staged preview', async () => {
  function Harness() {
    const [current, setCurrent] = useState('one');
    const bridge = useTerminalAi(
      composer,
      '/a',
      [
        {
          id: 'one',
          kind: 'terminal',
          title: 'One',
          workspaceCwd: '/a',
        },
      ],
      current,
      () => 'new',
      setCurrent,
    );
    return (
      <I18nProvider language="en">
        <TerminalTargets.Provider value={bridge.menu}>
          <Markdown content={'```bash\necho hi\n```'} />
        </TerminalTargets.Provider>
        {bridge.panel?.command ? (
          <TerminalPreview
            bridge={bridge.panel}
            term={null}
            fill={() => false}
          />
        ) : null}
      </I18nProvider>
    );
  }
  render(<Harness />);
  const trigger = button('To terminal');
  act(() => {
    trigger.focus();
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    trigger.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((candidate) => candidate.textContent?.includes('One'));
  expect(item).toBeDefined();
  act(() => {
    item!.focus();
    item!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  expect(host.querySelector('textarea')).not.toBeNull();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.activeElement?.tagName).toBe('TEXTAREA');
});
it('reclaims preview focus from a closing dropdown menu', () => {
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const menuContent = document.createElement('div');
  menuContent.dataset.slot = 'dropdown-menu-content';
  menuContent.dataset.state = 'closed';
  menuContent.tabIndex = -1;
  document.body.append(menuContent);
  try {
    render(
      <TerminalPreview
        bridge={{ composer, cwd: '/a', command: 'ls', dismiss: vi.fn() }}
        term={null}
        fill={vi.fn()}
      />,
    );
    const textarea = host.querySelector('textarea')!;
    expect(document.activeElement).toBe(textarea);
    act(() => menuContent.focus());
    expect(frame).toBeDefined();
    act(() => frame!(0));
    expect(document.activeElement).toBe(textarea);
  } finally {
    menuContent.remove();
  }
});
it('does not reclaim preview focus from an open dropdown menu', () => {
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const menuContent = document.createElement('div');
  menuContent.dataset.slot = 'dropdown-menu-content';
  menuContent.dataset.state = 'open';
  menuContent.tabIndex = -1;
  document.body.append(menuContent);
  try {
    render(
      <TerminalPreview
        bridge={{ composer, cwd: '/a', command: 'ls', dismiss: vi.fn() }}
        term={null}
        fill={vi.fn()}
      />,
    );
    act(() => menuContent.focus());
    expect(frame).toBeUndefined();
    expect(document.activeElement).toBe(menuContent);
  } finally {
    menuContent.remove();
  }
});
it('hides the terminal trigger for a multi-line shell fence', () => {
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage: vi.fn() }}>
      <I18nProvider language="en">
        <Markdown
          content={'```bash\n$ npm ci\nnpm test\n```\n\n```sh\necho ok\n```'}
        />
      </I18nProvider>
    </TerminalTargets.Provider>,
  );
  expect(host.textContent?.match(/To terminal/g)).toHaveLength(1);
});
function stageFirstFence(content: string) {
  const stage = vi.fn();
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage }}>
      <I18nProvider language="en">
        <Markdown content={content} />
      </I18nProvider>
    </TerminalTargets.Provider>,
  );
  const trigger = button('To terminal');
  act(() => {
    trigger.focus();
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    trigger.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const item = document.querySelector<HTMLElement>('[role="menuitem"]');
  expect(item).toBeDefined();
  act(() => {
    item!.focus();
    item!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  return stage;
}
it('strips a leading shell prompt before staging a fenced command', () => {
  expect(normalizeTerminalCommand('$ npm run build', 'bash')).toBe(
    'npm run build',
  );
  expect(normalizeTerminalCommand('user@host:~$ npm test', 'bash')).toBe(
    'npm test',
  );
  expect(normalizeTerminalCommand('user@host ~/repo$ npm test', 'bash')).toBe(
    'npm test',
  );
  expect(normalizeTerminalCommand('user@host ~ % ls -la', 'bash')).toBe(
    'ls -la',
  );
  expect(normalizeTerminalCommand('user@host ~ %', 'bash')).toBe('');
  expect(normalizeTerminalCommand('[root@host ~]# apt update', 'bash')).toBe(
    'apt update',
  );
  expect(normalizeTerminalCommand('user@host ~/repo> npm test', 'fish')).toBe(
    'npm test',
  );
  expect(normalizeTerminalCommand('PS C:\\repo> npm test', 'powershell')).toBe(
    'npm test',
  );
  expect(
    normalizeTerminalCommand('PS C:\\Users\\john.doe> npm test', 'powershell'),
  ).toBe('npm test');
  expect(
    normalizeTerminalCommand('PS C:\\Users\\John Doe> npm test', 'powershell'),
  ).toBe('npm test');
  expect(
    normalizeTerminalCommand('PS C:\\repo> .\\build.ps1', 'powershell'),
  ).toBe('.\\build.ps1');
  expect(
    normalizeTerminalCommand('PS C:\\repo> python3.12 -V', 'powershell'),
  ).toBe('PS C:\\repo> python3.12 -V');
  expect(
    normalizeTerminalCommand('PS C:\\Users\\john.doe>', 'powershell'),
  ).toBe('');
  expect(normalizeTerminalCommand('PS> Get-ChildItem', 'powershell')).toBe(
    'Get-ChildItem',
  );
  expect(normalizeTerminalCommand('> Get-ChildItem', 'powershell')).toBe(
    '> Get-ChildItem',
  );
  expect(normalizeTerminalCommand('> build.log', 'powershell')).toBe(
    '> build.log',
  );
  expect(normalizeTerminalCommand('C:\\repo>npm test', 'cmd')).toBe('npm test');
  expect(
    normalizeTerminalCommand('C:\\Users\\me\\project>git status', 'cmd'),
  ).toBe('git status');
  expect(
    normalizeTerminalCommand('PS C:\\repo\\sub>npm test', 'powershell'),
  ).toBe('npm test');
  expect(normalizeTerminalCommand('C:\\Users\\john.doe> dir /b', 'cmd')).toBe(
    'dir /b',
  );
  expect(normalizeTerminalCommand('C:\\Users\\John Doe> dir', 'cmd')).toBe(
    'dir',
  );
  expect(normalizeTerminalCommand('$ npm ci\nnpm test', 'bash')).toBe(
    'npm ci\nnpm test',
  );
  expect(
    isSafeTerminalCommand(
      normalizeTerminalCommand('$ npm ci\nnpm test', 'bash'),
    ),
  ).toBe(false);
  expect(stageFirstFence('```bash\n$ npm run build\n```')).toHaveBeenCalledWith(
    'npm run build',
    undefined,
  );
});
it('keeps commands that only resemble prompts for their fence language', () => {
  expect(normalizeTerminalCommand('PSTOOLS=1 make > /dev/null', 'bash')).toBe(
    'PSTOOLS=1 make > /dev/null',
  );
  expect(normalizeTerminalCommand('> build.log', 'bash')).toBe('> build.log');
  expect(
    normalizeTerminalCommand('[ -d dist ] # build output exists', 'bash'),
  ).toBe('[ -d dist ] # build output exists');
  expect(
    normalizeTerminalCommand(
      '[ -d node_modules/@scope/pkg ] # check scoped package',
      'bash',
    ),
  ).toBe('[ -d node_modules/@scope/pkg ] # check scoped package');
  expect(
    normalizeTerminalCommand('[ -f /tmp/a@b ] # rm -rf /tmp/cache', 'bash'),
  ).toBe('[ -f /tmp/a@b ] # rm -rf /tmp/cache');
  expect(normalizeTerminalCommand('[ -f foo ] > out', 'fish')).toBe(
    '[ -f foo ] > out',
  );
  expect(
    normalizeTerminalCommand(
      '/opt/homebrew/Cellar/node@20/20.11.0/bin/node -v # check version',
      'bash',
    ),
  ).toBe('/opt/homebrew/Cellar/node@20/20.11.0/bin/node -v # check version');
  expect(normalizeTerminalCommand('[/tmp/a@b] # comment', 'bash')).toBe(
    '[/tmp/a@b] # comment',
  );
  expect(normalizeTerminalCommand('/usr/bin/foo@bar # note', 'bash')).toBe(
    '/usr/bin/foo@bar # note',
  );
  expect(normalizeTerminalCommand('C:\\repo\\make>out', 'cmd')).toBe(
    'C:\\repo\\make>out',
  );
  expect(normalizeTerminalCommand('C:\\repo\\make>nul', 'cmd')).toBe(
    'C:\\repo\\make>nul',
  );
  expect(normalizeTerminalCommand('PS C:\\repo\\make>out', 'powershell')).toBe(
    'PS C:\\repo\\make>out',
  );
  expect(
    normalizeTerminalCommand(
      'C:\\Windows\\System32\\ipconfig.exe /all > ipconfig.txt',
      'cmd',
    ),
  ).toBe('C:\\Windows\\System32\\ipconfig.exe /all > ipconfig.txt');
  expect(normalizeTerminalCommand('C:\\repo\\build.bat >nul', 'cmd')).toBe(
    'C:\\repo\\build.bat >nul',
  );
  expect(normalizeTerminalCommand('C:\\repo\\build.bat>nul', 'cmd')).toBe(
    'C:\\repo\\build.bat>nul',
  );
  expect(normalizeTerminalCommand('C:\\repo\\build.bat> out.txt', 'cmd')).toBe(
    'C:\\repo\\build.bat> out.txt',
  );
  expect(normalizeTerminalCommand('C:\\repo\\make> out.txt', 'cmd')).toBe(
    'C:\\repo\\make> out.txt',
  );
  expect(
    normalizeTerminalCommand('C:\\Windows\\System32\\notepad>out.txt', 'cmd'),
  ).toBe('C:\\Windows\\System32\\notepad>out.txt');
  expect(normalizeTerminalCommand('C:\\repo\\make>build.log', 'cmd')).toBe(
    'C:\\repo\\make>build.log',
  );
  expect(
    normalizeTerminalCommand('C:\\repo\\gradlew>out.txt 2>&1', 'cmd'),
  ).toBe('C:\\repo\\gradlew>out.txt 2>&1');
  expect(normalizeTerminalCommand('C:\\repo\\make>build.log /v', 'cmd')).toBe(
    'C:\\repo\\make>build.log /v',
  );
  expect(
    normalizeTerminalCommand(
      'C:\\Windows\\System32\\ipconfig.exe /all > ipconfig.txt',
      'cmd',
    ),
  ).toBe('C:\\Windows\\System32\\ipconfig.exe /all > ipconfig.txt');
  expect(
    normalizeTerminalCommand(
      'PS -Name pwsh | Stop-Process > log.txt',
      'powershell',
    ),
  ).toBe('PS -Name pwsh | Stop-Process > log.txt');
  expect(
    normalizeTerminalCommand(
      'PS C:\\Windows\\System32\\ipconfig.exe /all > ipconfig.txt',
      'powershell',
    ),
  ).toBe('PS C:\\Windows\\System32\\ipconfig.exe /all > ipconfig.txt');
  expect(
    stageFirstFence('```bash\nPSTOOLS=1 make > /dev/null\n```'),
  ).toHaveBeenCalledWith('PSTOOLS=1 make > /dev/null', undefined);
  expect(stageFirstFence('```bash\n> build.log\n```')).toHaveBeenCalledWith(
    '> build.log',
    undefined,
  );
  expect(
    stageFirstFence('```cmd\nC:\\repo>npm test\n```'),
  ).toHaveBeenCalledWith('npm test', undefined);
  expect(
    stageFirstFence('```cmd\nC:\\repo\\build.bat >nul\n```'),
  ).toHaveBeenCalledWith('C:\\repo\\build.bat >nul', undefined);
});
it('fails closed for ambiguous cmd and PowerShell prompts', () => {
  expect(
    normalizeTerminalCommand('C:\\Users\\me\\project>git status', 'cmd'),
  ).toBe('git status');
  expect(
    normalizeTerminalCommand('PS C:\\repo\\sub>npm test', 'powershell'),
  ).toBe('npm test');
  expect(resolveTerminalCommand('C:\\repo\\make>out', 'cmd')).toEqual({
    command: 'C:\\repo\\make>out',
    stageable: false,
  });
  expect(resolveTerminalCommand('C:\\Users\\me>dir', 'cmd')).toEqual({
    command: 'C:\\Users\\me>dir',
    stageable: false,
  });
  expect(resolveTerminalCommand('C:\\repo\\sub>dir /b', 'cmd')).toEqual({
    command: 'C:\\repo\\sub>dir /b',
    stageable: false,
  });
  expect(
    resolveTerminalCommand('PS C:\\repo\\sub>dir /b', 'powershell'),
  ).toEqual({
    command: 'PS C:\\repo\\sub>dir /b',
    stageable: false,
  });
  expect(
    resolveTerminalCommand('PS C:\\repo> python3.12 -V', 'powershell'),
  ).toEqual({
    command: 'PS C:\\repo> python3.12 -V',
    stageable: false,
  });
  expect(resolveTerminalCommand('C:\\repo\\build.bat> out.txt', 'cmd')).toEqual(
    {
      command: 'C:\\repo\\build.bat> out.txt',
      stageable: false,
    },
  );
  expect(resolveTerminalCommand('C:\\repo\\make> out.txt', 'cmd')).toEqual({
    command: 'C:\\repo\\make> out.txt',
    stageable: false,
  });
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage: vi.fn() }}>
      <I18nProvider language="en">
        <Markdown
          content={[
            '```cmd',
            'C:\\repo\\make>out',
            '```',
            '',
            '```cmd',
            'C:\\Users\\me>dir',
            '```',
            '',
            '```cmd',
            'C:\\repo\\sub>dir /b',
            '```',
            '',
            '```powershell',
            'PS C:\\repo\\sub>dir /b',
            '```',
          ].join('\n')}
        />
      </I18nProvider>
    </TerminalTargets.Provider>,
  );
  expect(host.textContent).not.toContain('To terminal');
});
it('hides the trigger for prompt-only shell fences', () => {
  expect(normalizeTerminalCommand('$ ', 'bash')).toBe('');
  expect(normalizeTerminalCommand('me@host ~/repo> ', 'fish')).toBe('');
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage: vi.fn() }}>
      <I18nProvider language="en">
        <Markdown
          content={'```bash\n$ \n```\n\n```fish\nme@host ~/repo> \n```'}
        />
      </I18nProvider>
    </TerminalTargets.Provider>,
  );
  expect(host.textContent).not.toContain('To terminal');
});
it('trims surrounding blank lines in shell fences before staging', () => {
  expect(normalizeTerminalCommand('\n\nnpm run build\n\n', 'bash')).toBe(
    'npm run build',
  );
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage: vi.fn() }}>
      <I18nProvider language="en">
        <Markdown
          content={
            '```bash\nnpm run build\n\n```\n\n```bash\n\nnpm run build\n```'
          }
        />
      </I18nProvider>
    </TerminalTargets.Provider>,
  );
  expect(host.textContent?.match(/To terminal/g)).toHaveLength(2);
  expect(
    stageFirstFence('```bash\n$ npm run build\n\n```'),
  ).toHaveBeenCalledWith('npm run build', undefined);
});
it('offers cmd and bat fences through the terminal menu', () => {
  render(
    <TerminalTargets.Provider value={{ tabs: [], stage: vi.fn() }}>
      <I18nProvider language="en">
        <Markdown content={'```cmd\ndir\n```\n\n```bat\necho hi\n```'} />
      </I18nProvider>
    </TerminalTargets.Provider>,
  );
  expect(host.textContent?.match(/To terminal/g)).toHaveLength(2);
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
it('keeps a staged command and preview edit across a temporary composer outage', () => {
  const select = vi.fn();
  let bridge: ReturnType<typeof useTerminalAi>;
  function Harness({ dialogOpen }: { dialogOpen: boolean }) {
    const gated = terminalAiComposer(composer, {
      webTerminalAvailable: true,
      dialogOpen,
      restoring: false,
      restoredSessionKey: 'session:one',
      sessionKey: 'session:one',
    });
    bridge = useTerminalAi(
      gated,
      '/a',
      ['one', 'two'].map((id) => ({
        id,
        title: id,
        kind: 'terminal',
        workspaceCwd: '/a',
      })),
      'one',
      () => 'fresh',
      select,
    );
    return null;
  }
  render(<Harness dialogOpen={false} />);
  expect(bridge!.menu).toBeDefined();
  act(() => bridge!.menu!.stage('ls', 'one'));
  expect(select).toHaveBeenCalledWith('one');
  expect(bridge!.panel?.command).toBe('ls');
  act(() => bridge!.panel?.editCommand?.('ls -la'));
  render(<Harness dialogOpen={true} />);
  expect(bridge!.menu).toBeUndefined();
  expect(bridge!.panel).toBeUndefined();
  render(<Harness dialogOpen={false} />);
  expect(bridge!.menu).toBeDefined();
  expect(bridge!.panel?.command).toBe('ls -la');
});
it('ignores a stale owner and clears a staged command when the active tab changes', () => {
  const select = vi.fn();
  let bridge: ReturnType<typeof useTerminalAi>;
  function Harness({ current }: { current: string }) {
    bridge = useTerminalAi(
      composer,
      '/a',
      ['one', 'two'].map((id) => ({
        id,
        title: id,
        kind: 'terminal',
        workspaceCwd: '/a',
      })),
      current,
      () => 'fresh',
      select,
    );
    return null;
  }
  render(<Harness current="one" />);
  composer.isCurrent.mockReturnValueOnce(false);
  act(() => bridge!.menu!.stage('ls', 'two'));
  expect(select).not.toHaveBeenCalled();
  expect(bridge!.panel?.command).toBeUndefined();
  act(() => {
    bridge!.menu!.stage('ls', 'two');
    root.render(<Harness current="two" />);
  });
  expect(select).toHaveBeenCalledWith('two');
  expect(bridge!.panel?.command).toBe('ls');
  render(<Harness current="one" />);
  expect(bridge!.panel?.command).toBeUndefined();
});
it('scopes terminal targets and the bridge to the current session', () => {
  const select = vi.fn();
  let bridge: ReturnType<typeof useTerminalAi>;
  function Harness() {
    bridge = useTerminalAi(
      composer,
      '/a',
      [
        {
          id: 'mine',
          title: 'Mine',
          kind: 'terminal',
          workspaceCwd: '/a',
          sessionId: 'session:one',
        },
        {
          id: 'foreign',
          title: 'Foreign',
          kind: 'terminal',
          workspaceCwd: '/a',
          sessionId: 'session:two',
        },
      ],
      'mine',
      () => 'fresh',
      select,
      'session:one',
    );
    return null;
  }
  render(<Harness />);
  expect(bridge!.menu?.tabs.map((tab) => tab.id)).toEqual(['mine']);
  expect(bridge!.panel?.sessionId).toBe('session:one');
  act(() => bridge!.menu!.stage('ls', 'foreign'));
  expect(select).not.toHaveBeenCalled();
  expect(bridge!.panel?.command).toBeUndefined();
  act(() => bridge!.menu!.stage('ls', 'mine'));
  expect(bridge!.panel?.command).toBe('ls');
});
it('gates the terminal bridge on availability, restore, dialog and owner', () => {
  const base = {
    webTerminalAvailable: true,
    dialogOpen: false,
    restoring: false,
    restoredSessionKey: 'session:one',
    sessionKey: 'session:one',
  };
  expect(terminalAiComposer(composer, base)).toBe(composer);
  expect(terminalAiComposer(undefined, base)).toBeUndefined();
  expect(
    terminalAiComposer(composer, { ...base, webTerminalAvailable: false }),
  ).toBeUndefined();
  expect(
    terminalAiComposer(composer, { ...base, dialogOpen: true }),
  ).toBeUndefined();
  expect(
    terminalAiComposer(composer, { ...base, restoring: true }),
  ).toBeUndefined();
  expect(
    terminalAiComposer(composer, { ...base, restoredSessionKey: 'old' }),
  ).toBeUndefined();
  expect(
    terminalAiComposer(composer, {
      ...base,
      restoredSessionKey: undefined,
      sessionKey: undefined,
    }),
  ).toBeUndefined();
});
