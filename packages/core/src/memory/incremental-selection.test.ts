/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { selectIncrementalChanges } from './incremental-selection.js';

const predict = vi.hoisted(() => vi.fn());
vi.mock('../utils/sideQuery.js', () => ({ runSideQuery: predict }));

function select(
  statements: string[],
  ...items: Array<{
    id?: number;
    scope?: 'user' | 'project';
    type?: 'user' | 'feedback' | 'project';
    signal: string;
    first?: number;
    last?: number;
  }>
) {
  predict.mockResolvedValueOnce({
    keep: items.map((item) => ({
      id: 1,
      scope: 'project',
      type: 'project',
      ...item,
    })),
  });
  return selectIncrementalChanges(
    {} as Config,
    statements,
    [],
    new AbortController().signal,
  );
}

describe('incremental statement selection', () => {
  it('combines adjacent selected sentences from the same source in order', async () => {
    const rule = '本组每月按工号核对轮值。外派同事仍在原组登记。';
    const changes = await select(
      ['请查昨日记录。' + rule + '今天先看一月。'],
      { first: 3, last: 3, signal: '仍在原组' },
      { first: 2, last: 2, signal: '每月按' },
    );
    expect(changes?.map((c) => c.fact)).toEqual([rule]);
  });

  it.each([
    ['@private/exports/roster.csv 本组按编号核对轮值。', '按编号'],
    ['我在所有项目都负责整理值班表。', '负责'],
    ['I maintain the support rota across projects.', 'maintain'],
  ])('defers an ambiguous source or project scope %#', async (text, signal) => {
    await expect(select([text], { signal })).resolves.toBeUndefined();
  });

  it('does not copy a preceding request as cross-project context', async () => {
    await expect(
      select(['我这次要看所有项目。月报通常先给摘要。'], {
        signal: '通常',
        first: 2,
        last: 2,
      }),
    ).resolves.toBeUndefined();
  });

  it.each([
    ['本项目原先由夜班组负责。', '今后请在所有项目的日报先展示摘要。', '今后'],
    [
      'This project previously belonged to the night shift. ',
      'From now on show a synopsis in every project.',
      'From now on',
    ],
  ])(
    'does not copy unselected project information into a user topic %#',
    async (privateText, personal, signal) => {
      const changes = await select([privateText + personal], {
        first: 2,
        last: 2,
        signal,
        scope: 'user',
        type: 'feedback',
      });
      expect(changes?.map((c) => c.fact)).toEqual([personal]);
      expect(JSON.stringify(changes)).not.toContain(privateText.trim());
    },
  );

  it('rechecks a durable policy next to a temporary permission request', async () => {
    await expect(
      select(['请申请报表权限。', '本组约定每次授权都要复核。'], {
        id: 2,
        signal: '约定',
      }),
    ).resolves.toBeUndefined();
  });

  it('does not bridge an intervening task or drop an omitted exception', async () => {
    await expect(
      select(
        ['本组默认按周复核。查一下昨天的情况。双休日暂停复核。'],
        { first: 1, last: 1, signal: '默认' },
        { first: 3, last: 3, signal: '暂停' },
      ),
    ).resolves.toBeUndefined();
  });

  it('keeps an independent rule if another signal has no separate value', async () => {
    const fact = '仓库交接一律核对出库单。';
    const changes = await select(
      ['默认复核。', fact],
      { signal: '默认复核' },
      { id: 2, first: 2, last: 2, signal: '一律' },
    );
    expect(changes?.map((c) => c.fact)).toEqual([fact]);
  });

  it('skips the duration of a permission request without discarding an unrelated policy', async () => {
    const fact = '仓库交接一律核对出库单。';
    const changes = await select(
      ['请申请报表权限。', '有效期默认四周。', fact],
      { id: 2, signal: '默认' },
      { id: 3, signal: '一律' },
    );
    expect(changes?.map((c) => c.fact)).toEqual([fact]);
  });

  it.each([
    ['Can you make the report shorter.', 'make'],
    ['你的回复需要精简。', '需要'],
    ['选项为甲组/乙组/综合组。', '甲组/乙组/综合组'],
  ])(
    'does not treat task parameters as standing facts %#',
    async (text, signal) => {
      await expect(select([text], { signal })).resolves.toEqual([]);
    },
  );

  it('refuses a range on a long unnumbered input', async () => {
    await expect(
      select(['每月按工号核对排班。'.repeat(9)], {
        first: 1,
        last: 1,
        signal: '按工号',
      }),
    ).rejects.toThrow('Invalid memory change');
  });
});
