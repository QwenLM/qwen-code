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
let previousText = '';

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
    onInputTextChange: (text, meta) => {
      controller!.reconcileDraftText(text, {
        previousText: meta?.previousText ?? previousText,
        historyEvent: meta?.historyEvent,
      });
      previousText = text;
    },
  });
  return <div ref={composer.containerRef} />;
}

function makeAttribution(
  overrides: Partial<PromptLinkDraftAttribution> = {},
): PromptLinkDraftAttribution {
  return {
    linkId: 'firstLinkId123456789',
    appliedText: 'Linked body text',
    previousDraft: 'Original draft text',
    sourceVersion: 1,
    sessionId: 'session-undo',
    cwd: '/workspace',
    ...overrides,
  };
}

function pressKey(
  key: string,
  code: string,
  options: { ctrlKey?: boolean; shiftKey?: boolean } = {},
) {
  const targetEl = container.querySelector('.cm-content')!;
  const event = new KeyboardEvent('keydown', {
    key,
    code,
    ctrlKey: options.ctrlKey ?? false,
    shiftKey: options.shiftKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    targetEl.dispatchEvent(event);
  });
}

function setFilledText(text: string, attribution: PromptLinkDraftAttribution) {
  act(() => {
    composer!.setText(text, { isolateHistory: true });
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
  previousText = '';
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

describe('composer prompt-link fill undo integration', () => {
  it('keeps separate undo steps for sequential different-text links and restores the previous link on first undo', () => {
    const first = makeAttribution({
      linkId: 'firstLinkId123456789',
      appliedText: 'First linked text',
      previousDraft: 'Original draft text',
    });
    const second = makeAttribution({
      linkId: 'secondLinkId12345678',
      appliedText: 'Second linked text',
      previousDraft: 'First linked text',
    });

    setFilledText('First linked text', first);
    setFilledText('Second linked text', second);
    expect(currentText()).toBe('Second linked text');

    pressKey('z', 'KeyZ', { ctrlKey: true });
    expect(currentText()).toBe('First linked text');
    expect(controller!.resolve('First linked text', target)).toEqual({
      promptLinkId: first.linkId,
      promptLinkEdited: false,
    });
  });

  it('releases attribution after undoing both isolated link fills back to the original draft', () => {
    const first = makeAttribution({
      linkId: 'firstLinkId123456789',
      appliedText: 'First linked text',
      previousDraft: 'Original draft text',
    });
    const second = makeAttribution({
      linkId: 'secondLinkId12345678',
      appliedText: 'Second linked text',
      previousDraft: 'First linked text',
    });

    setFilledText('First linked text', first);
    setFilledText('Second linked text', second);
    pressKey('z', 'KeyZ', { ctrlKey: true });
    expect(currentText()).toBe('First linked text');
    pressKey('z', 'KeyZ', { ctrlKey: true });
    expect(currentText()).toBe('Original draft text');
    expect(controller!.resolve('Original draft text', target)).toBeUndefined();
  });

  it('pops chained same-text different-link fills back to the original draft without misattributing it', () => {
    const first = makeAttribution({
      linkId: 'firstSameText12345678',
      appliedText: 'Same linked text',
      previousDraft: 'Original draft text',
    });
    const second = makeAttribution({
      linkId: 'secondSameText1234567',
      appliedText: 'Same linked text',
      previousDraft: 'Same linked text',
    });

    setFilledText('Same linked text', first);
    setFilledText('Same linked text', second);
    pressKey('z', 'KeyZ', { ctrlKey: true });
    pressKey('z', 'KeyZ', { ctrlKey: true });
    expect(currentText()).toBe('Original draft text');
    expect(controller!.resolve('Original draft text', target)).toBeUndefined();
  });

  it('keeps attribution when a local deletion reaches the pre-apply draft and is undone', () => {
    const attribution = makeAttribution({
      linkId: 'trackedLinkId123456',
      appliedText: 'Audit auth boundary carefully',
      previousDraft: 'Audit auth boundary',
    });
    act(() => {
      composer!.setText('Audit auth boundary');
    });
    previousText = 'Audit auth boundary';
    setFilledText(attribution.appliedText, attribution);

    act(() => {
      composer!.setText('Audit auth boundary');
    });
    expect(currentText()).toBe('Audit auth boundary');
    pressKey('z', 'KeyZ', { ctrlKey: true });
    expect(currentText()).toBe(attribution.appliedText);
    expect(controller!.resolve(attribution.appliedText, target)).toEqual({
      promptLinkId: attribution.linkId,
      promptLinkEdited: false,
    });
  });
});
