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

const baseTarget = {
  sourceVersion: 3,
  sessionId: 'session-1',
  cwd: '/repo/a',
};

function makeAttribution(
  overrides: Partial<PromptLinkDraftAttribution> = {},
): PromptLinkDraftAttribution {
  return {
    linkId: 'trackedLinkId123456',
    appliedText: 'Linked prompt text',
    previousDraft: 'Original draft text',
    sourceVersion: 3,
    sessionId: 'session-1',
    cwd: '/repo/a',
    ...overrides,
  };
}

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
  it('keeps attribution across local-edit undo and releases it on fill undo', () => {
    const c = controller!;
    const base = makeAttribution();

    act(() => c.arm(base));
    act(() =>
      c.reconcileDraftText(`${base.appliedText} edited`, {
        previousText: base.appliedText,
      }),
    );
    act(() =>
      c.reconcileDraftText(base.appliedText, {
        previousText: `${base.appliedText} edited`,
        historyEvent: 'undo',
      }),
    );
    expect(c.resolve(base.appliedText, baseTarget)).toEqual({
      promptLinkId: base.linkId,
      promptLinkEdited: false,
    });

    act(() => c.arm(base));
    act(() =>
      c.reconcileDraftText(base.previousDraft!, {
        previousText: base.appliedText,
        historyEvent: 'undo',
      }),
    );
    expect(c.resolve(base.previousDraft!, baseTarget)).toBeUndefined();

    act(() => c.arm(base));
    act(() => c.reconcileDraftText('', { previousText: base.appliedText }));
    expect(c.resolve('typed replacement', baseTarget)).toEqual({
      promptLinkId: base.linkId,
      promptLinkEdited: true,
    });
  });

  it('releases attribution when a local deletion transiently restores the old draft and is then undone', () => {
    const c = controller!;
    const attribution = makeAttribution({
      linkId: 'trackedLinkId123456',
      appliedText: 'Audit auth boundary carefully',
      previousDraft: 'Audit auth boundary',
    });
    act(() => c.arm(attribution));
    act(() =>
      c.reconcileDraftText('Audit auth boundary', {
        previousText: attribution.appliedText,
      }),
    );
    act(() =>
      c.reconcileDraftText(attribution.appliedText, {
        previousText: 'Audit auth boundary',
        historyEvent: 'undo',
      }),
    );
    expect(c.resolve(attribution.appliedText, baseTarget)).toEqual({
      promptLinkId: attribution.linkId,
      promptLinkEdited: false,
    });
  });

  it('stacks sequential fills and restores the previous link on undo', () => {
    const c = controller!;
    const first = makeAttribution({
      linkId: 'firstLinkId123456789',
      appliedText: 'First linked text',
      previousDraft: 'Draft',
    });
    const second = makeAttribution({
      linkId: 'secondLinkId12345678',
      appliedText: 'Second linked text',
      previousDraft: 'First linked text',
    });
    act(() => c.arm(first));
    act(() => c.arm(second));
    act(() =>
      c.reconcileDraftText('First linked text', {
        previousText: 'Second linked text',
        historyEvent: 'undo',
      }),
    );
    expect(c.resolve('First linked text', baseTarget)).toEqual({
      promptLinkId: first.linkId,
      promptLinkEdited: false,
    });

    act(() => c.arm(first));
    act(() => c.arm(second));
    act(() =>
      c.reconcileDraftText('First linked text', {
        previousText: 'Second linked text',
        historyEvent: 'undo',
      }),
    );
    act(() =>
      c.reconcileDraftText('Draft', {
        previousText: 'First linked text',
        historyEvent: 'undo',
      }),
    );
    expect(c.resolve('Draft', baseTarget)).toBeUndefined();
  });

  it('pops chained same-text different-link fills back to the original draft', () => {
    const c = controller!;
    const first = makeAttribution({
      linkId: 'firstSameText12345678',
      appliedText: 'Same linked text',
      previousDraft: 'Draft',
    });
    const second = makeAttribution({
      linkId: 'secondSameText1234567',
      appliedText: 'Same linked text',
      previousDraft: 'Same linked text',
    });
    act(() => c.arm(first));
    act(() => c.arm(second));
    act(() =>
      c.reconcileDraftText('Draft', {
        previousText: 'Same linked text',
        historyEvent: 'undo',
      }),
    );
    expect(c.resolve('Draft', baseTarget)).toBeUndefined();
  });

  it('restores attribution when the fill is redone', () => {
    const c = controller!;
    const base = makeAttribution();
    act(() => c.arm(base));
    act(() =>
      c.reconcileDraftText(base.previousDraft!, {
        previousText: base.appliedText,
        historyEvent: 'undo',
      }),
    );
    act(() =>
      c.reconcileDraftText(base.appliedText, {
        previousText: base.previousDraft!,
        historyEvent: 'redo',
      }),
    );
    expect(c.resolve(base.appliedText, baseTarget)).toEqual({
      promptLinkId: base.linkId,
      promptLinkEdited: false,
    });
  });

  it('consumes on resolve and can restore the consumed attribution once', () => {
    const c = controller!;
    const base = makeAttribution();
    act(() => c.arm(base));
    expect(c.resolve('Linked prompt text expanded', baseTarget)).toEqual({
      promptLinkId: base.linkId,
      promptLinkEdited: true,
    });
    expect(
      c.resolve('Linked prompt text expanded', baseTarget),
    ).toBeUndefined();

    act(() => c.restoreResolved(base.linkId));
    expect(c.resolve('Linked prompt text expanded', baseTarget)).toEqual({
      promptLinkId: base.linkId,
      promptLinkEdited: true,
    });
  });
});
