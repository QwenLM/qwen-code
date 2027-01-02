/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { WebShellComposerTag } from '../customization';
import { formatPickedElementForComposer } from '../components/preview/preview-bridge';
import {
  addPreviewSelectionTags,
  stripPreviewSelectionBlocks,
} from './preview-selection-tag';

function previewBlock(overrides: {
  textPreview?: string;
  outerHtmlSnippet?: string;
}): string {
  return formatPickedElementForComposer(
    {
      url: 'http://localhost:4000/',
      selector: '#save',
      tagName: 'button',
      role: 'button',
      accessibleName: 'Save',
      textPreview: overrides.textPreview ?? 'Save',
      outerHtmlSnippet:
        overrides.outerHtmlSnippet ?? '<button id="save">Save</button>',
      bounds: { x: 1, y: 2, width: 80, height: 32 },
    },
    'http://localhost:4000/',
  );
}

it.each([
  [
    'backtick fence line inside the snippet',
    '```js\nconst a = 1;\n```</code></pre>',
    '<pre><code>```js\nconst a = 1;\n```</code></pre>',
  ],
  [
    'fence line in the middle of the snippet',
    '<div>before</div>\n```\n<span>after</span>',
    '<div>before</div>\n```\n<span>after</span>',
  ],
  [
    'multi-line picked text',
    'Save\n and continue',
    '<button id="save">Save\n and continue</button>',
  ],
])(
  'strips the formatted preview block without losing the trailing question (%s)',
  (_name, textPreview, outerHtmlSnippet) => {
    const block = previewBlock({ textPreview, outerHtmlSnippet });
    const text = `${block}\nwhy does this fail?`;
    const stripped = stripPreviewSelectionBlocks(text, [block]);
    expect(stripped).toBe('why does this fail?');
    expect(stripped).not.toContain('[Web Preview Element]');
    expect(stripped).not.toContain('```');
    expect(stripped).not.toContain('<div>');
  },
);

it('leaves unannotated preview-like prose, bullet lists, and indentation intact', () => {
  const prose =
    'Bug report: the composer keeps this block as plain text.\n\n[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save`\n- Element: <button> · bounds=1,2 80x32\n\nWhy is it stripped?';
  expect(stripPreviewSelectionBlocks(prose)).toBe(prose);

  const cssPlan =
    'Here is the CSS plan:\n- Selector: .btn\n- Element: button\nplease confirm';
  expect(stripPreviewSelectionBlocks(cssPlan)).toBe(cssPlan);

  const header =
    'Debug this snippet:\n[nav]\n- Selector: .active\n- Element: a\nwhy does it not highlight?';
  expect(stripPreviewSelectionBlocks(header)).toBe(header);

  const block = previewBlock({});
  expect(
    stripPreviewSelectionBlocks(`${block}\n    indented code line\nplain`, [
      block,
    ]),
  ).toBe('    indented code line\nplain');
});

it('strips a known preview block after a one-character edit without touching prose', () => {
  const block = previewBlock({});
  expect(
    stripPreviewSelectionBlocks(`${block.replace('#save', '#savf')}\nwhy`, [
      block,
    ]),
  ).toBe('why');
  const prose =
    'Bug report: the composer keeps this block as plain text.\n\n[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save`\n- Element: <button> · bounds=1,2 80x32\n\nWhy is it stripped?';
  expect(stripPreviewSelectionBlocks(prose, [block])).toBe(prose);
});

it.each([
  [
    'marker',
    (block: string) =>
      block.replace('[Web Preview Element]', '[Web Preview Elemen]'),
  ],
  ['url', (block: string) => block.replace('localhost:4000', 'localhost:4001')],
  ['selector insertion', (block: string) => block.replace('#save', '#saves')],
  [
    'html text',
    (block: string) => block.replace('Save</button>', 'Savo</button>'),
  ],
  [
    'two lines',
    (block: string) =>
      block
        .replace('localhost:4000', 'localhost:4001')
        .replace('#save', '#savf'),
  ],
])('strips a known preview block edited in %s', (_name, edit) => {
  const block = previewBlock({});
  expect(stripPreviewSelectionBlocks(`${edit(block)}\nwhy`, [block])).toBe(
    'why',
  );
});

it('sizes the selector code delimiter to the longest backtick run', () => {
  const block = formatPickedElementForComposer(
    {
      url: 'http://localhost:4000/',
      selector: '#a`b',
      tagName: 'button',
      role: 'button',
      accessibleName: 'Save',
      textPreview: 'Save',
      outerHtmlSnippet: '<button id="save">Save</button>',
      bounds: { x: 1, y: 2, width: 80, height: 32 },
    },
    'http://localhost:4000/',
  );
  const line = block
    .split('\n')
    .find((candidate) => candidate.startsWith('- Selector: '));
  expect(line).toBeDefined();
  const rest = line!.slice('- Selector: '.length);
  const open = /^`+/.exec(rest)?.[0] ?? '';
  const close = /`+$/.exec(rest)?.[0] ?? '';
  expect(open).toBe(close);
  const inner = rest.slice(open.length, rest.length - close.length);
  const longestInternalRun = Math.max(
    0,
    ...Array.from(inner.matchAll(/`+/g), (match) => match[0].length),
  );
  expect(open.length).toBeGreaterThan(longestInternalRun);
});

it('keeps same-selector preview tags from different routes at the composer boundary', () => {
  const createTag = (url: string, id: string): WebShellComposerTag => ({
    id,
    kind: 'preview-selection',
    label: '<button> Save',
    value: '#save',
    metadata: { previewUrl: url },
    serialized: `[Web Preview Element]\n- URL: ${url}\n- Selector: \`#save\`\n- Element: <button> · bounds=1,2 80x32\n`,
    removable: true,
  });
  const editor = {
    getTags: () => [],
    addTags: vi.fn(),
  };
  expect(
    addPreviewSelectionTags(editor, [
      createTag('http://localhost:4000/home', 'preview:home'),
      createTag('http://localhost:4000/about', 'preview:about'),
    ]),
  ).toBe(true);
  expect(editor.addTags).toHaveBeenCalledWith(
    [
      expect.objectContaining({
        id: 'preview:home',
        metadata: { previewUrl: 'http://localhost:4000/home' },
      }),
      expect.objectContaining({
        id: 'preview:about',
        metadata: { previewUrl: 'http://localhost:4000/about' },
      }),
    ],
    { placement: 'top' },
  );
});
