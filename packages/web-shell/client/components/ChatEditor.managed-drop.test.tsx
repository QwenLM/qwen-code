/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import { ChatEditor } from './ChatEditor';

let container: HTMLDivElement;
let root: Root;
const uploadWorkspaceFile = vi.fn().mockResolvedValue({ path: 'notes.txt' });

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  uploadWorkspaceFile.mockClear();
});

function render(
  fileDropAction?: 'upload' | 'attach',
  targetKey = 'session-a',
  attachmentsEnabled = false,
) {
  act(() => {
    root.render(
      <WebShellCustomizationProvider value={{ fileDropAction }}>
        <I18nProvider language="en">
          <ChatEditor
            commands={[]}
            onSubmit={vi.fn()}
            currentModel="qwen"
            currentMode="default"
            managedFileMenu
            attachmentsEnabled={attachmentsEnabled}
            workspaceFeaturesEnabled={false}
            fileUploadTarget={{
              client: { uploadWorkspaceFile },
              targetKey,
              maxBytes: 1024,
              createReference: (path) => ({
                id: path,
                kind: 'file',
                value: path,
              }),
            }}
          />
        </I18nProvider>
      </WebShellCustomizationProvider>,
    );
  });
}

async function dropFiles(files = [new File(['abc'], 'notes.txt')]) {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: { types: ['Files'], files },
  });
  await act(async () => {
    container
      .querySelector('[data-web-shell-composer-editor]')!
      .dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
}

async function drop() {
  await dropFiles();
}

it.each([undefined, 'attach'] as const)(
  'does not infer Managed upload consent from unavailable attachments (preference: %s)',
  async (preference) => {
    render(preference);
    await drop();
    expect(uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(
      document.querySelector<HTMLButtonElement>(
        '[data-drop-action="reference"]',
      )?.disabled,
    ).toBe(true);
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-drop-action="upload"]')!
        .click(),
    );
    expect(uploadWorkspaceFile).toHaveBeenCalledOnce();
  },
);

it('discards pending files when the Managed upload scope changes', async () => {
  render();
  await drop();
  expect(document.querySelector('[data-drop-action="upload"]')).not.toBeNull();
  render(undefined, 'session-b');
  expect(document.querySelector('[data-drop-action="upload"]')).toBeNull();
  expect(uploadWorkspaceFile).not.toHaveBeenCalled();
});

it('honors an explicit Managed upload policy', async () => {
  render('upload');
  await drop();
  expect(uploadWorkspaceFile).toHaveBeenCalledOnce();
  expect(
    document.querySelector('[data-web-shell-drop-choice-dialog]'),
  ).toBeNull();
});

it('offers and uploads every file from one Managed multi-file drop', async () => {
  render(undefined, 'session-a', true);
  await dropFiles([
    new File(['one'], 'first.txt'),
    new File(['two'], 'second.txt'),
  ]);
  const dialog = document.querySelector('[data-web-shell-drop-choice-dialog]');
  expect(dialog?.textContent).toContain('first.txt');
  expect(dialog?.textContent).toContain('second.txt');
  expect(
    document.querySelector<HTMLButtonElement>('[data-drop-action="reference"]')
      ?.disabled,
  ).toBe(false);
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>('[data-drop-action="upload"]')!
      .click(),
  );
  expect(uploadWorkspaceFile).toHaveBeenCalledTimes(2);
  expect(
    document.querySelector('[data-web-shell-drop-choice-dialog]'),
  ).toBeNull();
});
