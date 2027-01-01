/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { assert, describe, expect, it } from 'vitest';
import {
  content,
  fnCall,
  fnResponse,
} from '../../test-utils/model-fixtures.js';
import { convertLlmRequestToOpenAI } from './converter.js';
import { DEFAULT_MAX_REQUEST_IMAGES } from './image-budget.js';

const png = (data: string): Part => ({
  inlineData: { mimeType: 'image/png', data },
});

function result(id: string, parts: Part[]): Part {
  return {
    functionResponse: { name: 'read', id, response: { output: id }, parts },
  };
}

const calls = (...ids: string[]) =>
  content('model', ...ids.map((id) => fnCall('read', {}, id)));

function convert(contents: Content[], format: 'parts' | 'string' = 'parts') {
  const model = 'test-model';
  return convertLlmRequestToOpenAI(
    { model, contents },
    {
      model,
      startTime: 0,
      modalities: { image: true, pdf: true },
      splitToolMedia: true,
      toolResultContentFormat: format,
    },
  );
}

function splitShots(
  a: Part[],
  b: Part[],
  format: 'parts' | 'string' = 'parts',
) {
  return convert(
    [calls('A', 'B'), content('user', result('A', a), result('B', b))],
    format,
  );
}

const toolContents = (messages: ReturnType<typeof convert>) =>
  messages.filter((m) => m.role === 'tool').map((m) => m.content);

describe('split tool image ownership (#23655)', () => {
  it.each([
    ['parts', 2, '1,2', '3'],
    ['string', 2, '1,2', '3'],
    ['parts', 1, '1', '2,3'],
    ['string', 1, '1', '2,3'],
  ] as const)(
    'links %s replies to images when A returns %i of three',
    (format, cut, a, b) => {
      const data = ['aaa', 'bbb', 'ccc'];
      const images = data.map(png);
      const notice = '【媒体降质】photo.png：downsampled to 1568px';
      const messages = splitShots(
        [{ text: notice }, ...images.slice(0, cut)],
        images.slice(cut),
        format,
      );
      expect(messages).toMatchObject([
        { role: 'assistant' },
        { role: 'tool', tool_call_id: 'A', content: `A\n[images: ${a}]` },
        { role: 'tool', tool_call_id: 'B', content: `B\n[images: ${b}]` },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '(attached media from previous tool call)',
            },
            { type: 'text', text: notice },
            ...data.map((value) => ({
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${value}` },
            })),
          ],
        },
      ]);
    },
  );

  it.each(['parts', 'string'] as const)(
    'lists exactly three images before the next %s reply',
    (format) => {
      const messages = splitShots(
        ['aaa', 'bbb', 'ccc'].map(png),
        [png('ddd')],
        format,
      );
      expect(toolContents(messages)).toEqual([
        'A\n[images: 1,2,3]',
        'B\n[images: 4]',
      ]);
    },
  );

  it.each(['parts', 'string'] as const)(
    'lists all three images on A when B is text-only (%s)',
    (format) => {
      const messages = splitShots(['aaa', 'bbb', 'ccc'].map(png), [], format);
      expect(toolContents(messages)).toEqual([
        'A\n[images: 1,2,3]',
        format === 'string' ? 'B' : [{ type: 'text', text: 'B' }],
      ]);
    },
  );

  it.each(['a', 'b'])(
    'labels only the image-bearing string reply (%s)',
    (owner) => {
      const image = [png('aaa')];
      const messages =
        owner === 'a'
          ? splitShots(image, [], 'string')
          : splitShots([], image, 'string');
      expect(toolContents(messages)).toEqual(
        owner === 'a' ? ['A\n[images: 1]', 'B'] : ['A', 'B\n[images: 1]'],
      );
    },
  );

  it.each([1, 2])(
    'numbers surviving images after evicting the first %i',
    (count) => {
      const messages = splitShots(
        [png('aaa'), png('bbb')],
        Array.from({ length: DEFAULT_MAX_REQUEST_IMAGES - 2 + count }, () =>
          png('ccc'),
        ),
      );
      expect(toolContents(messages)).toEqual([
        count === 1 ? 'A\n[images: 1]' : 'A',
        `B\n[images: ${3 - count}-${DEFAULT_MAX_REQUEST_IMAGES}]`,
      ]);
      const parts = messages.at(-1)?.content;
      assert(Array.isArray(parts));
      expect(parts[count]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('已淘汰'),
      });
      expect(parts[count + 1]).toMatchObject({
        type: 'image_url',
        image_url: {
          url:
            count === 1
              ? 'data:image/png;base64,bbb'
              : 'data:image/png;base64,ccc',
        },
      });
    },
  );

  // These cases follow today's orphan cleanup policy. If it changes, labels
  // must still refer only to images in the final attachment, in wire order.
  it('does not reference an attachment dropped with a trailing orphan', () => {
    const messages = convert([
      calls('A', 'B'),
      content(
        'user',
        result('A', [png('aaa')]),
        result('B', [png('bbb')]),
        fnResponse('stale', { output: 'X' }, 'X'),
      ),
    ]);
    expect(messages).toMatchObject([
      { role: 'assistant' },
      { role: 'tool', tool_call_id: 'A', content: 'A' },
      { role: 'tool', tool_call_id: 'B', content: 'B' },
    ]);
  });

  it('counts images still present after their orphaned reply is removed', () => {
    const messages = convert([
      calls('B'),
      content('user', result('A', [png('aaa')]), result('B', [png('bbb')])),
    ]);
    expect(messages).toMatchObject([
      { role: 'assistant' },
      { role: 'tool', tool_call_id: 'B', content: 'B\n[images: 2]' },
      {
        role: 'user',
        content: [
          { type: 'text' },
          { image_url: { url: 'data:image/png;base64,aaa' } },
          { image_url: { url: 'data:image/png;base64,bbb' } },
        ],
      },
    ]);
  });

  it('restarts numbering per attachment and skips files and text', () => {
    const messages = convert([
      calls('A', 'B'),
      content('user', result('A', [png('aaa')]), result('B', [png('bbb')])),
      calls('C', 'D'),
      content(
        'user',
        result('C', [
          png('one'),
          {
            inlineData: {
              mimeType: 'application/pdf',
              data: 'pdf',
              displayName: 'doc.pdf',
            },
          },
          ...['two', 'three', 'four'].map(png),
        ]),
        fnResponse('read', { output: 'D' }, 'D'),
      ),
    ]);
    expect(toolContents(messages)).toEqual([
      'A\n[images: 1]',
      'B\n[images: 2]',
      'C\n[images: 1-4]',
      [{ type: 'text', text: 'D' }],
    ]);
    expect(messages.at(-1)).toMatchObject({
      role: 'user',
      content: [
        'text',
        'image_url',
        'file',
        'image_url',
        'image_url',
        'image_url',
      ].map((type) => ({ type })),
    });
  });
});
