/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it } from 'vitest';
import { blankPreviewTab, livePreviewTab } from './web-preview-tabs';

const url = new URL('https://preview.example/');

it('prefers the active blank, then any blank, never a populated tab', () => {
  const a = blankPreviewTab([], null, 'A');
  const b = blankPreviewTab([], null, 'B');
  const page = { ...a, url: url.href };
  expect(b.id).not.toBe(a.id);
  expect(blankPreviewTab([a, b], b.id, 'C')).toBe(b);
  expect(blankPreviewTab([page, b], page.id, 'C')).toBe(b);
  expect(blankPreviewTab([page], page.id, 'C').id).not.toBe(page.id);
});

it('preserves the mounted identity and viewport while updating the title', () => {
  const tab = livePreviewTab([], url, 'One', 's');
  tab.viewport = 'mobile';
  expect(livePreviewTab([tab], url, 'One', 's')).toBe(tab);
  expect(
    livePreviewTab([tab], new URL('https://PREVIEW.example:443'), 'Two', 's'),
  ).toEqual({ ...tab, title: 'Two' });
  expect(livePreviewTab([], url, 'One', 's').id).not.toBe(tab.id);
});

it.each([
  ['?q=1', 's', 'a', '/project'],
  ['#section', 's', 'a', '/project'],
  ['', 'other', 'a', '/project'],
  ['', 's', 'b', '/project'],
  ['', 's', 'a', '/other'],
  ['', undefined, 'a', '/project'],
])(
  'isolates %s session %s workspace %s cwd %s',
  (suffix, session, workspace, cwd) => {
    const tab = livePreviewTab([], url, 'One', 's', 'a', '/project');
    expect(
      livePreviewTab(
        [tab],
        new URL(url.href + suffix),
        'One',
        session,
        workspace,
        cwd,
      ).id,
    ).not.toBe(tab.id);
  },
);

it('does not infer a live source from legacy IDs, manual URLs or missing sessions', () => {
  const manual = {
    ...blankPreviewTab([], null, 'One'),
    id: 'web-preview:s:turn:id',
    url: url.href,
  };
  expect(livePreviewTab([manual], url, 'One', 's').id).not.toBe(manual.id);
  const unknown = livePreviewTab([], url, 'One', undefined);
  expect(livePreviewTab([unknown], url, 'One', undefined).id).not.toBe(
    unknown.id,
  );
});
