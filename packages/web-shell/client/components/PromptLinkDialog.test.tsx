// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PromptLinkContext } from '../config/standalone';
import type { EditorHandle } from '../hooks/useComposerCore';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import type { ParsedPromptLink } from '../utils/prompt-link';
import { PromptLinkDialog } from './PromptLinkDialog';

let root: Root;
const dismiss = vi.fn();
const setText = vi.fn();
const getText = vi.fn(() => '');
const saveCurrentDraftToHistory = vi.fn();
const isShellMode = vi.fn(() => false);
const hasAttachments = vi.fn(() => false);
const editor = {
  current: {
    setText,
    getText,
    saveCurrentDraftToHistory,
    isShellMode,
    hasAttachments,
  } as unknown as EditorHandle,
};

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  getText.mockReturnValue('');
  isShellMode.mockReturnValue(false);
  hasAttachments.mockReturnValue(false);
  root = createRoot(document.createElement('div'));
});

afterEach(() => act(() => root.unmount()));

function show(
  opts: {
    sessionId?: string;
    cwd?: string;
    workspaceId?: string;
    ready?: boolean;
    language?: WebShellLanguage;
    link?: ParsedPromptLink;
  } = {},
) {
  const sessionId = 'sessionId' in opts ? opts.sessionId : 's';
  const cwd = 'cwd' in opts ? opts.cwd : '/one';
  const workspaceId = 'workspaceId' in opts ? opts.workspaceId : 'ws-1';
  const ready = opts.ready ?? true;
  const language = opts.language ?? 'zh-CN';
  const link = opts.link ?? { sessionId: 's', text: 'hello', removed: 1 };
  act(() =>
    root.render(
      <I18nProvider language={language}>
        <PromptLinkContext.Provider value={{ link, dismiss }}>
          <PromptLinkDialog
            editor={editor}
            sessionId={sessionId}
            cwd={cwd}
            workspaceId={workspaceId}
            version={1}
            ready={ready}
          />
        </PromptLinkContext.Provider>
      </I18nProvider>,
    ),
  );
}

function click(text: string) {
  const button = Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent === text,
  );
  expect(button).toBeDefined();
  act(() => button!.click());
}

it('waits for readiness and only applies cleaned text after confirmation', () => {
  show({ ready: false });
  expect(document.querySelector('dialog,[role="dialog"]')).toBeNull();
  show();
  expect(document.body.textContent).toContain('已移除隐藏字符数： 1');
  expect(document.body.textContent).toContain('请先阅读再填入草稿');
  expect(document.body.textContent).toContain('/one · s');
  expect(setText).not.toHaveBeenCalled();
  click('用作草稿');
  expect(saveCurrentDraftToHistory).not.toHaveBeenCalled();
  expect(setText).toHaveBeenCalledWith('hello');
  expect(dismiss).toHaveBeenCalledOnce();
});

it('warns before replacing an existing draft and saves the old draft to history', () => {
  getText.mockReturnValue('existing draft');
  show({ language: 'en' });
  expect(document.body.textContent).toContain(
    'Confirming replaces your current draft without sending it.',
  );
  expect(
    Array.from(document.querySelectorAll('button')).some(
      (b) => b.textContent === 'Cancel',
    ),
  ).toBe(true);
  click('Use as draft');
  expect(saveCurrentDraftToHistory).toHaveBeenCalledOnce();
  expect(setText).toHaveBeenCalledWith('hello');
});

it('surfaces hidden-character alerts even when the prompt is rejected', () => {
  show({
    language: 'en',
    link: { sessionId: 's', text: '', removed: 2 },
  });
  expect(document.body.textContent).toContain('Hidden characters removed: 2');
  expect(document.body.textContent).toContain('Invalid prompt');
  expect(
    Array.from(document.querySelectorAll('button')).some(
      (b) => b.textContent === 'Close',
    ),
  ).toBe(true);
});

it('waits for requested workspaceId before opening', () => {
  const link: ParsedPromptLink = {
    sessionId: undefined,
    workspaceId: 'ws-2',
    text: 'hello',
    removed: 0,
  };
  show({ sessionId: undefined, workspaceId: 'ws-1', cwd: '/one', link });
  expect(document.querySelector('dialog,[role="dialog"]')).toBeNull();
  expect(dismiss).not.toHaveBeenCalled();
  show({ sessionId: undefined, workspaceId: 'ws-2', cwd: '/two', link });
  expect(document.body.textContent).toContain('/two');
});

it.each([
  ['s', '/two', 'ws-1'],
  ['other', '/one', 'ws-1'],
  ['s', '/one', 'ws-2'],
])('drops a pending preview on target change %s %s %s', (id, cwd, wsId) => {
  show();
  show({ sessionId: id, cwd, workspaceId: wsId });
  expect(dismiss).toHaveBeenCalledOnce();
  expect(document.body.textContent).not.toContain('hello');
  expect(setText).not.toHaveBeenCalled();
});

it.each([isShellMode, hasAttachments])(
  'checks editor safety again on confirmation',
  (guard) => {
    show();
    guard.mockReturnValueOnce(true);
    click('用作草稿');
    expect(setText).not.toHaveBeenCalled();
  },
);
