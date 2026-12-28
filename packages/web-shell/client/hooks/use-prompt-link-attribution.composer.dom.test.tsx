// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  usePromptLinkAttribution,
  type PromptLinkAttributionController,
  type PromptLinkDraftAttribution,
} from './use-prompt-link-attribution';
import { useComposerCore, type UseComposerCoreReturn } from './useComposerCore';

let root: Root;
let container: HTMLDivElement;
let composer: UseComposerCoreReturn | null = null;
let controller: PromptLinkAttributionController | null = null;

const target = {
  sourceVersion: 1,
  sessionId: 'session-undo',
  cwd: '/workspace',
};

function Harness() {
  controller = usePromptLinkAttribution();
  composer = useComposerCore({
    onSubmit: vi.fn(),
    commands: [],
    editorTheme: {},
    atWorkspaceCwd: '/workspace',
    sessionId: 'session-undo',
    onPromptLinkFillMarkers: (markers) => {
      controller!.reconcileFillMarkers(markers);
    },
    onDraftReplaced: () => controller!.clear(),
  });
  return <div ref={composer.containerRef} />;
}

function makeAttribution(
  overrides: Partial<PromptLinkDraftAttribution> = {},
): PromptLinkDraftAttribution {
  return {
    linkId: 'firstLinkId123456789',
    appliedText: 'Linked body text',
    fillToken: 'fill-token-1',
    sourceVersion: 1,
    sessionId: 'session-undo',
    cwd: '/workspace',
    ...overrides,
  };
}

function pressKey(
  key: string,
  code: string,
  options: {
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
  } = {},
) {
  const targetEl = container.querySelector('.cm-content')!;
  const event = new KeyboardEvent('keydown', {
    key,
    code,
    ctrlKey: options.ctrlKey ?? false,
    metaKey: options.metaKey ?? false,
    shiftKey: options.shiftKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    targetEl.dispatchEvent(event);
  });
}

function pressRedo() {
  const targetEl = container.querySelector('.cm-content')!;
  const event = new Event('beforeinput', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'inputType', { value: 'historyRedo' });
  act(() => {
    targetEl.dispatchEvent(event);
  });
}

function applyFill(text: string, attribution: PromptLinkDraftAttribution) {
  act(() => {
    composer!.setText(text, {
      isolateHistory: true,
      fillToken: attribution.fillToken,
    });
    controller!.arm(attribution);
  });
}

function currentText() {
  return composer!.getText();
}

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  composer = null;
  controller = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <WebShellPortalRootContext.Provider value={null}>
        <I18nProvider language="en">
          <Harness />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
  await act(async () => {
    composer!.setText('Original draft text');
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('composer prompt-link fill undo markers', () => {
  it('restores the previous link when undoing one same-text different-ID fill', () => {
    const first = makeAttribution({
      linkId: 'firstLinkId123456789',
      appliedText: 'Same linked text',
      fillToken: 'fill-a',
    });
    const second = makeAttribution({
      linkId: 'secondLinkId12345678',
      appliedText: 'Same linked text',
      fillToken: 'fill-b',
    });
    applyFill('Same linked text', first);
    applyFill('Same linked text', second);

    pressKey('z', 'KeyZ', { ctrlKey: true });
    expect(currentText()).toBe('Same linked text');
    expect(controller!.resolve('Same linked text', target)).toEqual({
      promptLinkId: first.linkId,
      promptLinkEdited: false,
    });
  });

  it('keeps attribution on the redone link after undo-all then one redo for chained same-text fills', () => {
    const first = makeAttribution({
      linkId: 'firstLinkId123456789',
      appliedText: 'Same linked text',
      fillToken: 'fill-a',
    });
    const second = makeAttribution({
      linkId: 'secondLinkId12345678',
      appliedText: 'Same linked text',
      fillToken: 'fill-b',
    });
    applyFill('Same linked text', first);
    applyFill('Same linked text', second);

    pressKey('z', 'KeyZ', { ctrlKey: true });
    pressKey('z', 'KeyZ', { ctrlKey: true });
    expect(currentText()).toBe('Original draft text');
    pressRedo();
    expect(currentText()).toBe('Same linked text');
    expect(controller!.resolve('Same linked text', target)).toEqual({
      promptLinkId: first.linkId,
      promptLinkEdited: false,
    });
  });

  it('keeps attribution after undoing a local edit whose text matches the fill difference', async () => {
    await act(async () => {
      composer!.setText('Explain this messag');
    });
    const attribution = makeAttribution({
      linkId: 'fillLinkId123456789',
      appliedText: 'Explain this message',
      fillToken: 'fill-case-2',
    });
    applyFill('Explain this message', attribution);

    await act(async () => {
      composer!.setText('Explain this messag');
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    await act(async () => {
      composer!.insertText('e');
    });
    expect(currentText()).toBe('Explain this message');

    pressKey('z', 'KeyZ', { ctrlKey: true });
    expect(currentText()).toBe('Explain this messag');
    expect(controller!.resolve('Explain this messag', target)).toEqual({
      promptLinkId: attribution.linkId,
      promptLinkEdited: true,
    });
  });

  it('clears attribution when editing a shell card replaces the draft', () => {
    const attribution = makeAttribution({
      linkId: 'fillLinkId123456789',
      appliedText: 'Linked body text',
      fillToken: 'fill-shell-edit',
    });
    applyFill('Linked body text', attribution);

    act(() => {
      composer!.handle.editShellCommand('pwd');
    });
    expect(currentText()).toBe('pwd');
    pressKey('Escape', 'Escape');

    expect(controller!.resolve('pwd', target)).toBeUndefined();
    expect(controller!.resolve('fresh question', target)).toBeUndefined();
  });

  it('keeps separate undo steps for sequential different-text links', () => {
    const first = makeAttribution({
      linkId: 'firstLinkId123456789',
      appliedText: 'First linked text',
      fillToken: 'fill-first',
    });
    const second = makeAttribution({
      linkId: 'secondLinkId12345678',
      appliedText: 'Second linked text',
      fillToken: 'fill-second',
    });
    applyFill('First linked text', first);
    applyFill('Second linked text', second);

    pressKey('z', 'KeyZ', { ctrlKey: true });
    expect(currentText()).toBe('First linked text');
    pressKey('z', 'KeyZ', { ctrlKey: true });
    expect(currentText()).toBe('Original draft text');
    expect(controller!.resolve('Original draft text', target)).toBeUndefined();
  });
});
