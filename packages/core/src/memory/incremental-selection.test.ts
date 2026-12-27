/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  hasGroundedValue,
  matchesTopic,
  selectIncrementalChanges,
  type Change,
} from './incremental-selection.js';
import type { ScannedAutoMemoryDocument } from './structured-scan.js';

const predict = vi.hoisted(() => vi.fn());
vi.mock('../utils/sideQuery.js', () => ({ runSideQuery: predict }));

function select(
  statements: string[],
  ...items: Array<{
    id?: number;
    kind?: 'standalone' | 'needs_context' | 'task';
    scope?: 'user' | 'project';
    type?: 'user' | 'feedback' | 'project';
    signal: string;
    first?: number;
    last?: number;
  }>
) {
  predict.mockResolvedValueOnce({
    keep: items.map((item) => ({
      kind: 'standalone',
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
  it('rejects cancellation inside selection even when the result is empty', async () => {
    const controller = new AbortController();
    predict.mockImplementationOnce(() => {
      controller.abort(new Error('cancel selection'));
      return { keep: [] };
    });
    await expect(
      selectIncrementalChanges(
        {} as Config,
        ['A task.'],
        [],
        controller.signal,
      ),
    ).rejects.toThrow('cancel selection');
  });

  it('requires a relationship outside a bare numeric label', () => {
    expect(hasGroundedValue('Routing 42', ['Routing'])).toBe(false);
    expect(hasGroundedValue('Default to 42', ['Default to'])).toBe(true);
  });

  it('matches two body terms only within scope', () => {
    const change = {
      scope: 'project',
      fact: 'New policy.',
      keywords: ['blue', 'checklist'],
    } as Change;
    const doc = {
      scope: 'project',
      body: 'Previous blue checklist',
      title: 'Archive',
      keywords: [],
    } as unknown as ScannedAutoMemoryDocument;
    expect(matchesTopic(change, doc)).toBe(true);
    expect(matchesTopic(change, { ...doc, body: 'Previous checklist' })).toBe(
      false,
    );
    expect(matchesTopic(change, { ...doc, scope: 'user' })).toBe(false);
  });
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
    const { contents } = predict.mock.lastCall![1];
    expect(JSON.parse(contents[0].parts[0].text)).toEqual([
      { id: 1, text: '每月按工号核对排班。'.repeat(9) },
    ]);
  });

  it.each([
    ['请申请报表权限。', '生产权限归安全组管理。', '归安全组'],
    [
      'Please request access to staging.',
      'Access reviews happen quarterly.',
      'reviews',
    ],
  ])(
    'rechecks an independent access policy after %s',
    async (request, policy, signal) => {
      await expect(
        select([request, policy], { id: 2, signal }),
      ).resolves.toBeUndefined();
    },
  );

  it.each([
    ['生产数据库不能碰，除非有变更单。', '不能碰'],
    ['Please make the report shorter.', 'make'],
    [
      '本仓库的分支模型统一采用 trunk/release/hotfix 命名。',
      'trunk/release/hotfix',
    ],
  ])(
    'rechecks an ambiguous selection instead of confirming a write or a no-op: %s',
    async (fact, signal) => {
      await expect(select([fact], { signal })).resolves.toBeUndefined();
    },
  );

  it.each([
    ['本组默认每周五发版。除节假日外延后一天。', 1, '默认'],
    ['仅限财务复核时例外。本项目的周报一律隐藏金额。', 2, '一律隐藏'],
    ['以前发版需要双人审批。旧规则作废。', 2, '作废'],
    ['以前请把日志发我看下。该规则已不再适用。', 2, '不再适用'],
  ])('defers a context-dependent sentence in %s', async (text, at, signal) => {
    await expect(
      select([text], { first: at, last: at, signal }),
    ).resolves.toBeUndefined();
  });

  it('rechecks a revocation even when its selected range includes an earlier task', async () => {
    await expect(
      select(['以前请把日志发我看下。该规则已不再适用。'], {
        first: 1,
        last: 2,
        signal: '不再适用',
      }),
    ).resolves.toBeUndefined();
  });

  it('defers context-dependent model decisions and omits explicit tasks', async () => {
    const text = 'Use the backup process for those batches.';
    await expect(
      select([text], { signal: 'Use', kind: 'needs_context' }),
    ).resolves.toBeUndefined();
    await expect(
      select([text], { signal: 'Use', kind: 'task' }),
    ).resolves.toEqual([]);
  });

  it('checks for exceptions in neighboring user parts', async () => {
    await expect(
      select(
        ['Every release must use blue.', 'Cancelled releases are exempt.'],
        { signal: 'must use' },
      ),
    ).resolves.toBeUndefined();
  });

  it('rechecks a slash-list signal alongside a separate durable rule', async () => {
    await expect(
      select(
        ['选项为甲组/乙组/综合组。', '本组发版一律双人审批。'],
        { signal: '甲组/乙组/综合组' },
        { id: 2, signal: '一律' },
      ),
    ).resolves.toBeUndefined();
  });

  it('keeps a self-contained permission and omits common auxiliary words from its retrieval terms', async () => {
    const fact = 'You may approve refund requests.';
    const changes = await select([fact], { signal: 'may approve' });
    expect(changes?.[0].fact).toBe(fact);
    expect(changes?.[0].keywords).not.toContain('You');
  });

  it.each([{ scope: 'user', type: 'user' }, { type: 'feedback' }] as const)(
    'rechecks adjacent selections with different scope or type %o',
    async (overrides) => {
      await expect(
        select(
          ['本组每月按工号核对轮值。外派同事仍在原组登记。'],
          { first: 1, last: 1, signal: '每月按' },
          { first: 2, last: 2, signal: '仍在原组', ...overrides },
        ),
      ).resolves.toBeUndefined();
    },
  );

  it('rechecks overlapping keywords only within the same scope', async () => {
    const facts = [
      'Release blue checklist for staging builds.',
      'Release green checklist for staging builds.',
    ];
    const first = { signal: 'blue' };
    const second = { id: 2, signal: 'green' };
    await expect(select(facts, first, second)).resolves.toBeUndefined();
    await expect(
      select(facts, first, { ...second, scope: 'user', type: 'feedback' }),
    ).resolves.toHaveLength(2);
  });

  it.each([
    ['Should we use UTC?', 'we use'],
    ['假设所有报告用 UTC。', '报告'],
  ])('omits non-assertions %s', async (text, signal) => {
    await expect(select([text], { signal })).resolves.toEqual([]);
  });

  it('separates a team context from a personal cross-project preference', async () => {
    const fact = '本项目周报一律隐藏金额。';
    await expect(
      select(['我们在所有项目都采用同一套评审流程。' + fact], {
        first: 2,
        last: 2,
        signal: '一律隐藏',
      }),
    ).resolves.toMatchObject([{ fact }]);
    await expect(
      select(
        ['I work across all projects. Monthly reports always hide prices.'],
        {
          first: 2,
          last: 2,
          signal: 'always',
        },
      ),
    ).resolves.toBeUndefined();
  });
});
