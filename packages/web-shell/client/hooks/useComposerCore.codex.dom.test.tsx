// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { replyQuote } from '../test/replyQuoteHelper';
import { normalizeDraftTags } from './composer-codex-tags';
import {
  getInlineComposerTags,
  type UseComposerCoreReturn,
} from './useComposerCore';
import {
  mountComposerHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../test/composerHarness';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let latest: UseComposerCoreReturn;
const tag = {
  id: 'builtin:codex',
  serialized: '@codex',
  metadata: { sessionId: 's', cwd: '/w' },
};
const previewTag = {
  id: 'preview:cta',
  kind: 'preview-selection' as const,
  label: '<button> Submit',
  value: '#cta-btn',
  serialized: '[Web Preview Element]\n#cta-btn',
  removable: true,
};
async function mount(coarse = false, sessionId = 's') {
  const onSubmit = vi.fn();
  const mounted = await mountComposerHarness({
    coarse,
    sessionId,
    atWorkspaceCwd: '/w',
    commands: [{ name: 'model', description: 'Model' }],
    onSubmit,
    onComposer: (c) => {
      latest = c;
    },
  });
  return { ...mounted, onSubmit };
}
function typeText(text: string) {
  latest.mobileComposer!.onChange({
    target: { value: text },
  } as React.ChangeEvent<HTMLTextAreaElement>);
}
afterEach(() => {
  unmountComposerMount();
  restoreComposerPointerDevice();
  localStorage.clear();
});

it.each(['inline', 'top'] as const)(
  'restores builtin Codex tag metadata through a %s draft',
  async (placement) => {
    await mount();
    act(() => {
      latest.setText('go');
      latest.addTags([tag], { placement });
      window.dispatchEvent(new Event('pagehide'));
    });
    unmountComposerMount();
    const { onSubmit } = await mount();
    expect(
      placement === 'inline'
        ? getInlineComposerTags(latest.viewRef.current!)
        : latest.composerTags,
    ).toEqual([tag]);
    act(() => latest.submitText());
    expect(onSubmit.mock.calls[0]?.[4]).toMatchObject({
      codexTags: [{ id: 'builtin:codex', metadata: tag.metadata }],
    });
  },
);

it.each(['', 'Make it green'])(
  'restores a preview-selection tag through a real draft remount (%s)',
  async (text) => {
    await mount();
    act(() => {
      if (text) latest.setText(text);
      latest.addTags([previewTag], { placement: 'top' });
    });
    act(() => window.dispatchEvent(new Event('pagehide')));
    unmountComposerMount();
    await mount();
    expect(latest.composerTags).toEqual([previewTag]);
    expect(latest.getText()).toBe(text);
  },
);

it('blocks slash commands while a preview-selection tag is pending', async () => {
  const { onSubmit } = await mount();
  act(() => {
    latest.setText('/model');
    latest.addTags([previewTag], { placement: 'top' });
  });
  act(() => latest.submitText());
  expect(onSubmit).not.toHaveBeenCalled();
  expect(latest.composerTags).toEqual([previewTag]);
  expect(latest.getText()).toBe('/model');
});

it('does not restore a preview-selection tag removed before reload', async () => {
  await mount();
  act(() => {
    latest.setText('go');
    latest.addTags([previewTag], { placement: 'top' });
    window.dispatchEvent(new Event('pagehide'));
  });
  unmountComposerMount();
  await mount();
  expect(latest.composerTags).toEqual([previewTag]);
  act(() => latest.removeTopTag(previewTag.id));
  act(() => window.dispatchEvent(new Event('pagehide')));
  unmountComposerMount();
  await mount();
  expect(latest.composerTags).toEqual([]);
  expect(latest.getText()).toBe('go');
});

it('keeps preview-selection tags when normalizing a draft without Codex', () => {
  expect(
    normalizeDraftTags({ tags: [previewTag], inlineTags: [] }, false),
  ).toEqual({ tags: [previewTag], inlineTags: [] });
});

it('drops non-file reference tags from a draft without Codex', () => {
  const other = {
    id: 'ext:example',
    kind: 'extension' as const,
    label: '@ext',
    value: 'ext',
    serialized: '@ext',
    metadata: { command: 'ext' },
  };
  expect(
    normalizeDraftTags(
      {
        tags: [other],
        inlineTags: [{ start: 0, end: 4, text: '@ext', tag: other }],
      },
      false,
    ),
  ).toEqual({ tags: [], inlineTags: [] });
});

it('keeps the source quote visible to the Codex submit gate after reload', async () => {
  const quote = replyQuote('quoted', 'Earlier reply');
  await mount();
  act(() => {
    latest.setText('explain');
    latest.addTags([tag], { placement: 'top' });
    latest.handle.addReplyQuote?.(quote);
    window.dispatchEvent(new Event('pagehide'));
  });
  unmountComposerMount();
  const { onSubmit } = await mount();
  act(() => latest.submitText());
  expect(onSubmit.mock.calls[0]?.[4]).toMatchObject({
    codexTags: [expect.objectContaining({ id: tag.id })],
    draftReplyQuotes: [quote],
  });
});

it('does not restore a top Codex tag removed before reload', async () => {
  await mount();
  act(() => {
    latest.setText('go');
    latest.addTags([tag], { placement: 'top' });
    window.dispatchEvent(new Event('pagehide'));
  });
  unmountComposerMount();
  await mount();
  expect(latest.composerTags).toEqual([tag]);
  act(() => latest.removeTopTag('builtin:codex'));
  act(() => window.dispatchEvent(new Event('pagehide')));
  unmountComposerMount();
  await mount();
  expect(latest.composerTags).toEqual([]);
  expect(latest.getText()).toBe('go');
});

it.each(['file', 'session', 'extension'] as const)(
  'keeps a mixed Codex and %s draft mixed after reload',
  async (kind) => {
    const other = {
      id: kind + ':README',
      kind,
      value: 'README',
      serialized: '@README',
    };
    await mount();
    act(() => {
      latest.setText('explain');
      latest.addTags([tag], { placement: 'inline', position: 'end' });
      latest.addTags([other], { placement: 'inline', position: 'end' });
      window.dispatchEvent(new Event('pagehide'));
    });
    unmountComposerMount();
    const { onSubmit } = await mount();
    expect(
      getInlineComposerTags(latest.viewRef.current!)
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(['builtin:codex', other.id]);
    act(() => latest.submitText());
    expect(onSubmit.mock.calls[0]?.[4]).toMatchObject({
      codexTags: expect.arrayContaining([
        expect.objectContaining({ id: 'builtin:codex' }),
        expect.objectContaining({ id: other.id }),
      ]),
    });
  },
);

it('restores a top Codex tag through a touch draft without file persistence', async () => {
  await mount(true);
  act(() => {
    typeText('explain');
    latest.addTags([tag]);
    window.dispatchEvent(new Event('pagehide'));
  });
  unmountComposerMount();
  const remount = await mount(true);
  expect(latest.composerTags).toEqual([tag]);
  expect(latest.getText()).toBe('explain');
  act(() => latest.submitText());
  expect(remount.onSubmit.mock.calls[0]?.[4]).toMatchObject({
    codexTags: [expect.objectContaining({ id: 'builtin:codex' })],
  });
});

it('restores a top Codex tag when switching back on touch', async () => {
  const touchTag = { ...tag, metadata: { ...tag.metadata, sessionId: 's1' } };
  const mounted = await mount(true, 's1');
  act(() => {
    typeText('explain');
    latest.addTags([touchTag]);
  });
  await mounted.rerender({ sessionId: 's2' });
  expect(latest.composerTags).toEqual([]);
  await mounted.rerender({ sessionId: 's1' });
  expect(latest.composerTags).toEqual([touchTag]);
  expect(latest.getText()).toBe('explain');
});
