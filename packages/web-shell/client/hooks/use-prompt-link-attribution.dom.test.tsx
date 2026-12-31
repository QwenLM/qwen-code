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
    appliedText: 'Explain this message',
    fillToken: 'fill-token-1',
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
  it('switches attribution by fill markers without relying on text transitions', () => {
    const c = controller!;
    const first = makeAttribution({
      linkId: 'firstLinkId123456789',
      fillToken: 'fill-a',
    });
    const second = makeAttribution({
      linkId: 'secondLinkId12345678',
      fillToken: 'fill-b',
    });

    act(() => c.arm(first));
    act(() => c.arm(second));
    expect(c.resolve(first.appliedText, baseTarget)).toEqual({
      promptLinkId: second.linkId,
      promptLinkEdited: false,
    });

    act(() => c.arm(first));
    act(() => c.arm(second));
    act(() => c.reconcileFillMarkers([{ token: 'fill-b', active: false }]));
    expect(c.resolve(first.appliedText, baseTarget)).toEqual({
      promptLinkId: first.linkId,
      promptLinkEdited: false,
    });

    act(() => c.arm(first));
    act(() => c.arm(second));
    act(() => c.reconcileFillMarkers([{ token: 'fill-b', active: false }]));
    act(() => c.reconcileFillMarkers([{ token: 'fill-a', active: false }]));
    expect(c.resolve(first.appliedText, baseTarget)).toBeUndefined();

    act(() => c.arm(first));
    act(() => c.arm(second));
    act(() => c.reconcileFillMarkers([{ token: 'fill-b', active: false }]));
    act(() => c.reconcileFillMarkers([{ token: 'fill-a', active: false }]));
    act(() => c.reconcileFillMarkers([{ token: 'fill-a', active: true }]));
    expect(c.resolve(first.appliedText, baseTarget)).toEqual({
      promptLinkId: first.linkId,
      promptLinkEdited: false,
    });

    act(() => c.arm(first));
    act(() => c.arm(second));
    act(() => c.reconcileFillMarkers([{ token: 'fill-b', active: false }]));
    act(() => c.reconcileFillMarkers([{ token: 'fill-b', active: true }]));
    expect(c.resolve(first.appliedText, baseTarget)).toEqual({
      promptLinkId: second.linkId,
      promptLinkEdited: false,
    });
  });

  it('keeps attribution across ordinary edits because they carry no fill markers', () => {
    const c = controller!;
    const attribution = makeAttribution();
    act(() => c.arm(attribution));
    act(() => c.reconcileFillMarkers([]));
    act(() =>
      c.reconcileFillMarkers([{ token: 'unrelated-fill', active: false }]),
    );
    expect(c.resolve('Explain this message edited', baseTarget)).toEqual({
      promptLinkId: attribution.linkId,
      promptLinkEdited: true,
    });

    act(() => c.arm(attribution));
    expect(c.resolve(attribution.appliedText, baseTarget)).toEqual({
      promptLinkId: attribution.linkId,
      promptLinkEdited: false,
    });
  });

  it('consumes on resolve and can restore the consumed attribution once', () => {
    const c = controller!;
    const base = makeAttribution();
    act(() => c.arm(base));
    expect(c.resolve('Explain this message expanded', baseTarget)).toEqual({
      promptLinkId: base.linkId,
      promptLinkEdited: true,
    });
    expect(
      c.resolve('Explain this message expanded', baseTarget),
    ).toBeUndefined();

    act(() => c.restoreResolved(base.linkId));
    expect(c.resolve('Explain this message expanded', baseTarget)).toEqual({
      promptLinkId: base.linkId,
      promptLinkEdited: true,
    });
  });
});
