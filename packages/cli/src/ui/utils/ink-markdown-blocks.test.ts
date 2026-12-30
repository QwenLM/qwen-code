/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseInkMarkdownBlocks } from './ink-markdown-blocks.js';

describe('parseInkMarkdownBlocks table rows', () => {
  it('keeps delimiter-shaped table body rows and header alignment', () => {
    const lines = [
      '| Item | Status |',
      '| :--- | ---: |',
      '| --- | --- |',
      '| build | passed |',
      '| :---: | ---: |',
    ];
    const table = [...parseInkMarkdownBlocks(lines, true, false)].find(
      (block) => block.kind === 'table',
    );
    expect(table).toMatchObject({
      aligns: ['left', 'right'],
      rows: [
        ['---', '---'],
        ['build', 'passed'],
        [':---:', '---:'],
      ],
    });
  });

  it('keeps delimiter-shaped rows without outer pipes as table data', () => {
    const lines = [
      '| Item | Status |',
      '| :--- | ---: |',
      '--- | ---',
      '| build | passed |',
    ];
    const blocks = [...parseInkMarkdownBlocks(lines, true, false)];
    const table = blocks.find((block) => block.kind === 'table');
    expect(table).toMatchObject({
      aligns: ['left', 'right'],
      rows: [
        ['---', '---'],
        ['build', 'passed'],
      ],
    });
    expect(
      blocks.some((block) => block.kind === 'text' && block.tableFallback),
    ).toBe(false);
  });

  it('keeps a one-sided delimiter row as table data', () => {
    const lines = [
      '| Item | Status |',
      '| :--- | ---: |',
      '| --- | ---',
      '| build | passed |',
    ];
    const blocks = [...parseInkMarkdownBlocks(lines, true, false)];
    const table = blocks.find((block) => block.kind === 'table');
    expect(table).toMatchObject({
      aligns: ['left', 'right'],
      rows: [
        ['---', '---'],
        ['build', 'passed'],
      ],
    });
    expect(
      blocks.some((block) => block.kind === 'text' && block.tableFallback),
    ).toBe(false);
  });

  it('resets separator state for a second table', () => {
    const lines = [
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '| c | d |',
      '| --- | --- |',
      '| 3 | 4 |',
    ];
    const tables = [...parseInkMarkdownBlocks(lines, true, false)].filter(
      (block) => block.kind === 'table',
    );
    expect(tables).toHaveLength(2);
    expect(tables[0]).toMatchObject({
      aligns: ['left', 'left'],
      rows: [['1', '2']],
    });
    expect(tables[1]).toMatchObject({
      aligns: ['left', 'left'],
      rows: [['3', '4']],
    });
  });

  it('keeps delimiter-shaped table body rows while streaming', () => {
    const lines = ['| Item | Status |', '| :--- | ---: |', '| --- | --- |'];
    const table = [...parseInkMarkdownBlocks(lines, true, true)].find(
      (block) => block.kind === 'table',
    );
    expect(table).toMatchObject({
      aligns: ['left', 'right'],
      rows: [['---', '---']],
    });
  });
});
