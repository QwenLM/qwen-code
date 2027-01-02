/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import type React from 'react';
import {
  getPromptHistoryStorageKey,
  getShellHistoryStorageKey,
} from './useInputHistory';
import {
  mountComposerHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../test/composerHarness';
import type { UseComposerCoreReturn } from './useComposerCore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const workspace = '/workspace/preview-history';
const previewTag = {
  id: 'preview:cta',
  kind: 'preview-selection' as const,
  label: '<button> Save changes',
  value: '#save',
  serialized: '[Web Preview Element]\n#save',
  removable: true,
};

let latest: UseComposerCoreReturn;

async function mount(
  options: {
    coarse?: boolean;
    persistFileReferences?: boolean;
    shellModeEnabled?: boolean;
    commands?: Array<{ name: string; description: string }>;
  } = {},
) {
  const onSubmit = vi.fn();
  const notices: Array<{ tone: 'warning' | 'error'; message: string }> = [];
  const mounted = await mountComposerHarness({
    coarse: options.coarse ?? false,
    persistFileReferences: options.persistFileReferences,
    sessionId: 'session-a',
    atWorkspaceCwd: workspace,
    shellModeEnabled: options.shellModeEnabled,
    commands: options.commands,
    onSubmit,
    onImageIngestionNotice: (tone, message) => notices.push({ tone, message }),
    onComposer: (composer) => {
      latest = composer;
    },
  });
  return { ...mounted, onSubmit, notices };
}

function restoredPreviewBlock(block: string) {
  return {
    type: 'reference' as const,
    start: 0,
    end: block.length,
    text: block,
    reference: {
      id: 'preview:cta',
      kind: 'preview-selection',
      label: '<button> Save changes',
      value: '#save',
      serialized: block,
      removable: true,
    },
  } as never;
}

function pressHistoryKey(container: HTMLElement, key: 'ArrowUp' | 'ArrowDown') {
  container.querySelector('.cm-content')!.dispatchEvent(
    new KeyboardEvent('keydown', {
      key,
      code: key,
      bubbles: true,
    }),
  );
}

function searchEnter(): React.KeyboardEvent<HTMLInputElement> {
  return {
    key: 'Enter',
    ctrlKey: false,
    nativeEvent: { isComposing: false },
    preventDefault: vi.fn(),
  } as unknown as React.KeyboardEvent<HTMLInputElement>;
}

afterEach(() => {
  unmountComposerMount();
  restoreComposerPointerDevice();
  localStorage.clear();
});

it('preserves preview-selection tags through ArrowUp recall and blocks recalled slash commands', async () => {
  localStorage.setItem(
    getPromptHistoryStorageKey(workspace),
    JSON.stringify(['/model']),
  );
  const { container, onSubmit, notices } = await mount({
    commands: [{ name: 'model', description: 'Model' }],
  });
  act(() => {
    latest.setText('Make it green');
    latest.addTags([previewTag], { placement: 'top' });
  });
  act(() => pressHistoryKey(container, 'ArrowUp'));
  expect(latest.getText()).toBe('/model');
  expect(latest.composerTags).toEqual([previewTag]);
  act(() => latest.submitText());
  expect(onSubmit).not.toHaveBeenCalled();
  expect(latest.composerTags).toEqual([previewTag]);
  expect(
    notices.some(({ message }) =>
      message.includes('Preview elements require a regular message draft'),
    ),
  ).toBe(true);
  act(() => pressHistoryKey(container, 'ArrowDown'));
  expect(latest.getText()).toBe('Make it green');
  expect(latest.composerTags).toEqual([previewTag]);
});

it('preserves preview-selection tags when history search recalls a slash command', async () => {
  localStorage.setItem(
    getPromptHistoryStorageKey(workspace),
    JSON.stringify(['/model --fast']),
  );
  const { onSubmit, notices } = await mount({
    commands: [{ name: 'model', description: 'Model' }],
  });
  act(() => {
    latest.setText('Make it green');
    latest.addTags([previewTag], { placement: 'top' });
  });
  act(() => latest.searchState.openHistorySearch());
  act(() => latest.searchState.handleSearchKeyDown(searchEnter()));
  expect(onSubmit).not.toHaveBeenCalled();
  expect(latest.composerTags).toEqual([previewTag]);
  expect(latest.getText()).toBe('/model --fast');
  expect(
    notices.some(({ message }) =>
      message.includes('Preview elements require a regular message draft'),
    ),
  ).toBe(true);
});

it('blocks shell history search matches when preview-selection tags are pending', async () => {
  localStorage.setItem(
    getShellHistoryStorageKey(workspace),
    JSON.stringify(['ls']),
  );
  const { onSubmit, notices } = await mount({ shellModeEnabled: true });
  act(() => {
    latest.setShellMode(true);
    latest.addTags([previewTag], { placement: 'top' });
  });
  act(() => latest.searchState.openHistorySearch());
  act(() => latest.searchState.handleSearchKeyDown(searchEnter()));
  expect(onSubmit).not.toHaveBeenCalled();
  expect(latest.composerTags).toEqual([previewTag]);
  expect(
    notices.some(({ message }) =>
      message.includes('Preview elements require a regular message draft'),
    ),
  ).toBe(true);
});

it('does not resurrect a preview chip removed while browsing history', async () => {
  localStorage.setItem(
    getPromptHistoryStorageKey(workspace),
    JSON.stringify(['Older prompt']),
  );
  const { container } = await mount();
  act(() => {
    latest.setText('Make it green');
    latest.addTags([previewTag], { placement: 'top' });
  });
  act(() => pressHistoryKey(container, 'ArrowUp'));
  expect(latest.getText()).toBe('Older prompt');
  act(() => latest.removeTopTag(previewTag.id));
  expect(latest.composerTags).toEqual([]);
  act(() => pressHistoryKey(container, 'ArrowDown'));
  expect(latest.getText()).toBe('Make it green');
  expect(latest.composerTags).toEqual([]);
});

it.each(['add', 'remove', 'replace'] as const)(
  'persists a preview tag change while browsing history without saving the recalled text (%s)',
  async (change) => {
    localStorage.setItem(
      getPromptHistoryStorageKey(workspace),
      JSON.stringify(['Older prompt']),
    );
    const file = { id: 'file:notes', kind: 'file' as const, value: 'notes.md' };
    const options = { persistFileReferences: true };
    const { container } = await mount(options);
    act(() => {
      latest.setText('Original draft');
      latest.addTags(change === 'add' ? [file] : [file, previewTag]);
    });
    act(() => pressHistoryKey(container, 'ArrowUp'));
    expect(latest.getText()).toBe('Older prompt');
    const updated = {
      ...previewTag,
      serialized: '[Web Preview Element]\n#save v2',
    };
    act(() => {
      if (change === 'remove') latest.removeTopTag(previewTag.id);
      else latest.addTags([updated]);
    });
    expect(latest.composerTags).toEqual(change === 'remove' ? [] : [updated]);
    act(() => window.dispatchEvent(new Event('pagehide')));
    unmountComposerMount();
    await mount(options);
    expect(latest.getText()).toBe('Original draft');
    expect(latest.composerTags).toEqual(
      change === 'remove' ? [file] : [file, updated],
    );
  },
);

it.each([false, true])(
  'saves the edited message when a preview request is appended during history recall (coarse=%s)',
  async (coarse) => {
    localStorage.setItem(
      getPromptHistoryStorageKey(workspace),
      JSON.stringify(['Older prompt']),
    );
    const { container } = await mount({ coarse });
    act(() => latest.setText('Original draft'));
    act(() => {
      if (coarse) latest.pressEditingKey('up');
      else pressHistoryKey(container, 'ArrowUp');
    });
    expect(latest.getText()).toBe('Older prompt');
    act(() => {
      latest.addTags([previewTag]);
      latest.insertText('\nMake it green', { position: 'end' });
    });
    expect(latest.getText()).toBe('Older prompt\nMake it green');
    act(() => window.dispatchEvent(new Event('pagehide')));
    unmountComposerMount();
    await mount({ coarse });
    expect(latest.getText()).toBe('Older prompt\nMake it green');
    expect(latest.composerTags).toEqual([previewTag]);
  },
);

it('keeps serialized preview blocks out of prompt history', async () => {
  const { onSubmit } = await mount();
  act(() => {
    latest.setText('Make it green');
    latest.addTags([previewTag], { placement: 'top' });
  });
  act(() => latest.submitText());
  expect(onSubmit).toHaveBeenCalledTimes(1);
  const stored = JSON.parse(
    localStorage.getItem(getPromptHistoryStorageKey(workspace)) ?? '[]',
  );
  expect(stored).toContain('Make it green');
  expect(stored.join('\n')).not.toContain('[Web Preview Element]');
});

it('keeps an edited restored preview block out of prompt history', async () => {
  const { onSubmit } = await mount();
  const block =
    '[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save`\n- Element: <button> · bounds=1,2 80x32\n```html\n<button id="save">Save</button>\n```';
  const text = `${block}\n\nMake it green`;
  act(() => {
    latest.setText(text);
    latest.handle.restoreInputAnnotations?.([restoredPreviewBlock(block)]);
  });
  act(() => latest.setText(text.replace('#save', '#savf')));
  act(() => latest.handle.saveCurrentDraftToHistory());
  const readStored = () =>
    JSON.parse(
      localStorage.getItem(getPromptHistoryStorageKey(workspace)) ?? '[]',
    ) as string[];
  expect(readStored().join('\n')).not.toContain('[Web Preview Element]');
  expect(readStored().join('\n')).not.toContain('<button id="save">');
  expect(readStored().join('\n')).toContain('Make it green');
  act(() => latest.submitText());
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(readStored().join('\n')).not.toContain('[Web Preview Element]');
  expect(readStored().join('\n')).toContain('Make it green');
});

it('keeps a two-line edited restored preview block out of prompt history', async () => {
  const { onSubmit } = await mount();
  const block =
    '[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save`\n- Element: <button> · bounds=1,2 80x32\n```html\n<button id="save">Save</button>\n```';
  const text = `${block}\n\nMake it green`;
  act(() => {
    latest.setText(text);
    latest.handle.restoreInputAnnotations?.([restoredPreviewBlock(block)]);
  });
  act(() =>
    latest.setText(
      text
        .replace('localhost:4000', 'localhost:4001')
        .replace('#save', '#savf'),
    ),
  );
  act(() => latest.handle.saveCurrentDraftToHistory());
  const readStored = () =>
    JSON.parse(
      localStorage.getItem(getPromptHistoryStorageKey(workspace)) ?? '[]',
    ) as string[];
  expect(readStored().join('\n')).not.toContain('[Web Preview Element]');
  expect(readStored().join('\n')).not.toContain('localhost:4001');
  expect(readStored().join('\n')).toContain('Make it green');
  act(() => latest.submitText());
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(readStored().join('\n')).not.toContain('[Web Preview Element]');
  expect(readStored().join('\n')).not.toContain('localhost:4001');
  expect(readStored().join('\n')).toContain('Make it green');
});

it('blocks shell commands when a preview selection is restored as an annotation only', async () => {
  const { onSubmit, notices } = await mount({ shellModeEnabled: true });
  const text = 'selected preview element';
  act(() => {
    latest.setText(text);
    latest.handle.restoreInputAnnotations?.([restoredPreviewBlock(text)]);
    latest.setShellMode(true);
  });
  act(() => latest.submitText());
  expect(onSubmit).not.toHaveBeenCalled();
  expect(latest.getText()).toBe(text);
  expect(
    notices.some(({ message }) =>
      message.includes('Preview elements require a regular message draft'),
    ),
  ).toBe(true);
});

it('blocks a plain-text preview block in shell mode after its annotation is edited away', async () => {
  const { onSubmit, notices } = await mount({ shellModeEnabled: true });
  const block =
    '[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save`\n- Element: <button> · bounds=1,2 80x32';
  const text = `${block}\n\nMake it green`;
  act(() => {
    latest.setText(text);
    latest.handle.restoreInputAnnotations?.([restoredPreviewBlock(block)]);
  });
  act(() => latest.setText(text.replace('#save', '#savf')));
  act(() => latest.setShellMode(true));
  act(() => latest.submitText());
  expect(onSubmit).not.toHaveBeenCalled();
  expect(
    notices.some(({ message }) =>
      message.includes('Preview elements require a regular message draft'),
    ),
  ).toBe(true);
});

it('blocks a preview snapshot in shell mode when the marker line itself is edited', async () => {
  const { onSubmit, notices } = await mount({ shellModeEnabled: true });
  const block =
    '[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save`\n- Element: <button> · bounds=1,2 80x32';
  const text = `${block}\n\nMake it green`;
  act(() => {
    latest.setText(text);
    latest.handle.restoreInputAnnotations?.([restoredPreviewBlock(block)]);
  });
  act(() =>
    latest.setText(
      text.replace('[Web Preview Element]', '[Web Preview Elemen]'),
    ),
  );
  act(() => latest.setShellMode(true));
  act(() => latest.submitText());
  expect(onSubmit).not.toHaveBeenCalled();
  expect(
    notices.some(({ message }) =>
      message.includes('Preview elements require a regular message draft'),
    ),
  ).toBe(true);
});

it('blocks a shell submission when the marker survives but the Element line is deleted', async () => {
  const { onSubmit, notices } = await mount({ shellModeEnabled: true });
  const block =
    '[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save`\n- Element: <button> · bounds=1,2 80x32';
  const text = `${block}\n\nMake it green`;
  act(() => {
    latest.setText(text);
    latest.handle.restoreInputAnnotations?.([restoredPreviewBlock(block)]);
  });
  act(() => latest.setText(text.replace(/\n- Element:[^\n]*/, '')));
  act(() => latest.setShellMode(true));
  act(() => latest.submitText());
  expect(onSubmit).not.toHaveBeenCalled();
  expect(
    notices.some(({ message }) =>
      message.includes('Preview elements require a regular message draft'),
    ),
  ).toBe(true);
});

it('drops the restored annotation when its block is deleted and allows the shell submission', async () => {
  const { onSubmit, notices } = await mount({ shellModeEnabled: true });
  const block =
    '[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save`\n- Element: <button> · bounds=1,2 80x32';
  act(() => {
    latest.setText(`${block}\n\nMake it green`);
    latest.handle.restoreInputAnnotations?.([restoredPreviewBlock(block)]);
  });
  act(() => latest.setText('Make it green'));
  act(() => latest.setShellMode(true));
  act(() => latest.submitText());
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit.mock.calls[0]![0]).toContain('Make it green');
  expect(
    notices.some(({ message }) =>
      message.includes('Preview elements require a regular message draft'),
    ),
  ).toBe(false);
});

it('preserves quoted preview-format prose in prompt history without selection evidence', async () => {
  const { onSubmit } = await mount();
  const text =
    'Bug report: the composer keeps this block as plain text.\n\n[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save`\n- Element: <button> · bounds=1,2 80x32\n\nWhy is it stripped?';
  act(() => latest.setText(text));
  act(() => latest.submitText());
  expect(onSubmit).toHaveBeenCalledTimes(1);
  const stored = JSON.parse(
    localStorage.getItem(getPromptHistoryStorageKey(workspace)) ?? '[]',
  );
  expect(stored).toContain(text);
  expect(stored.join('\n')).toContain('[Web Preview Element]');
});

it('allows ordinary slash-prefixed messages but blocks real slash commands with preview tags', async () => {
  const { onSubmit, notices } = await mount({
    commands: [{ name: 'model', description: 'Model' }],
  });
  act(() => {
    latest.setText('/api/login returns 401 in production');
    latest.addTags([previewTag], { placement: 'top' });
  });
  act(() => latest.submitText());
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit.mock.calls[0]![0]).toContain(
    '/api/login returns 401 in production',
  );
  act(() => {
    latest.setText('/model');
    latest.addTags([previewTag], { placement: 'top' });
  });
  act(() => latest.submitText());
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(
    notices.some(({ message }) =>
      message.includes('Preview elements require a regular message draft'),
    ),
  ).toBe(true);
});
