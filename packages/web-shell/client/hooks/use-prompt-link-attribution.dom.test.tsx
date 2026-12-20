// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  usePromptLinkAttribution,
  type PromptLinkAttributionController,
  type PromptLinkDraftAttribution,
} from './use-prompt-link-attribution';

let root: Root;
let controller: PromptLinkAttributionController | null = null;

function Harness() {
  controller = usePromptLinkAttribution();
  return null;
}

const baseAttribution: PromptLinkDraftAttribution = {
  linkId: 'trackedLinkId123456',
  appliedText: 'Linked prompt text',
  previousDraft: 'Original draft text',
  sourceVersion: 3,
  sessionId: 'session-1',
  cwd: '/repo/a',
};

const target = {
  sourceVersion: 3,
  sessionId: 'session-1',
  cwd: '/repo/a',
};

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  controller = null;
  root = createRoot(document.createElement('div'));
  act(() => {
    root.render(<Harness />);
  });
});

afterEach(() => {
  act(() => root.unmount());
});

describe('usePromptLinkAttribution controller', () => {
  it('preserves the original previous draft across repeated applications of the same link and text', () => {
    const c = controller!;
    act(() => c.arm(baseAttribution));
    act(() =>
      c.arm({
        ...baseAttribution,
        previousDraft: baseAttribution.appliedText,
      }),
    );
    act(() => c.reconcileDraftText(baseAttribution.appliedText));
    expect(c.resolve(baseAttribution.appliedText, target)).toEqual({
      promptLinkId: baseAttribution.linkId,
      promptLinkEdited: false,
    });

    const c2 = controller!;
    act(() => c2.arm(baseAttribution));
    act(() =>
      c2.arm({
        ...baseAttribution,
        previousDraft: baseAttribution.appliedText,
      }),
    );
    act(() => c2.reconcileDraftText(baseAttribution.previousDraft!));
    expect(c2.resolve(baseAttribution.previousDraft!, target)).toBeUndefined();
  });

  it('consumes on resolve and can restore the consumed attribution once', () => {
    const c = controller!;
    act(() => c.arm(baseAttribution));
    expect(c.resolve('Linked prompt text expanded', target)).toEqual({
      promptLinkId: baseAttribution.linkId,
      promptLinkEdited: true,
    });
    expect(c.resolve('Linked prompt text expanded', target)).toBeUndefined();

    act(() => c.restoreResolved(baseAttribution.linkId));
    expect(c.resolve('Linked prompt text expanded', target)).toEqual({
      promptLinkId: baseAttribution.linkId,
      promptLinkEdited: true,
    });
  });

  it('releases attribution when the draft is restored or cleared', () => {
    const c = controller!;
    act(() => c.arm(baseAttribution));
    act(() => c.reconcileDraftText(''));
    expect(c.resolve('Linked prompt text', target)).toBeUndefined();

    act(() => c.arm(baseAttribution));
    act(() => c.reconcileDraftText('Original draft text'));
    expect(c.resolve('Original draft text', target)).toBeUndefined();
  });
});
