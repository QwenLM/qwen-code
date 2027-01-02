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
    expect(
      matchesTopic(
        { ...change, keywords: ['API'] },
        { ...doc, title: 'Rapid response playbook' },
      ),
    ).toBe(false);
    expect(
      matchesTopic(
        { ...change, keywords: ['审批'] },
        { ...doc, title: '发布审批指南' },
      ),
    ).toBe(true);
    expect(matchesTopic(change, { ...doc, body: 'New policy.' })).toBe(true);
    expect(
      matchesTopic(change, { ...doc, body: '', title: 'Blue release' }),
    ).toBe(true);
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

  it('does not bridge an intervening task', async () => {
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

  it('numbers eight sentences and requires a classification for each selection', async () => {
    const rule = '项目每月按工号核对排班。';
    await expect(
      select(['请查记录。'.repeat(7) + rule], {
        first: 8,
        last: 8,
        signal: '每月',
      }),
    ).resolves.toMatchObject([{ fact: rule }]);
    const { contents, schema, systemInstruction } = predict.mock.lastCall![1];
    const [input] = JSON.parse(contents[0].parts[0].text);
    expect(input.sentences).toHaveLength(8);
    expect(input.sentences[7]).toEqual({ number: 8, text: rule });
    expect(schema.properties.keep.items.required).toContain('kind');
    expect(schema.properties.keep.items.properties.kind.enum).toEqual([
      'standalone',
      'needs_context',
      'task',
    ]);
    expect(systemInstruction).toContain('needs_context');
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

  it.each([
    {
      statements: [
        'Every release must use blue.',
        'Check the build.',
        'Cancelled releases are exempt.',
      ],
      signal: 'must use',
    },
    {
      statements: ['All builds require review.', 'It no longer applies.'],
      signal: 'require',
    },
    {
      statements: [
        '每次发布都必须使用蓝色检查单。',
        '除非发布取消，改用绿色。',
      ],
      signal: '必须使用',
    },
  ])(
    'rechecks omitted context across the batch: $signal',
    async ({ statements, signal }) => {
      await expect(select(statements, { signal })).resolves.toBeUndefined();
    },
  );

  it.each([
    ['Only if approved.', 'approved'],
    ['The options are red/green/blue.', 'options'],
    ['可选项为甲组、乙组、综合组。', '可选项'],
    ['Ask an admin for staging access for 30 days.', 'staging access'],
    ['请管理员为部署开通权限，有效期默认 30 天。', '有效期'],
    ['删除临时构建目录。', '删除'],
    ['新建发布分支。', '新建'],
    ['I always use dark mode in all projects.', 'always use'],
    ['仅限财务复核。', '仅限'],
    ['原规则不再适用。', '不再适用'],
    ['Options: red/green/blue.', 'Options:'],
    ['选项为甲组、乙组、综合组。', '甲组'],
    ['Can you never push directly to main.', 'never push'],
    ['你的回复永远不要包含日志。', '永远不要'],
    ['Can you never push directly to main?', 'never push'],
  ])('rechecks a fragment or list: %s', async (text, signal) => {
    await expect(select([text], { signal })).resolves.toBeUndefined();
  });

  it.each([
    ['每次发版的说明文档必须翻译成中文。', '必须翻译'],
    ['待确认的变更单不得发布。', '不得发布'],
    ['尚未采纳的方案不得实施。', '不得实施'],
    ['Always use ' + 'blue '.repeat(55) + 'for QA review.', 'Always use'],
  ])('keeps the complete standing instruction: %s', async (text, signal) => {
    await expect(select([text], { signal })).resolves.toMatchObject([
      { fact: text },
    ]);
  });

  it('keeps a question mark in a URL in a rule', async () => {
    const text =
      'Always use https://example.com/search?q=logs for log lookups.';
    await expect(
      select([text], { signal: 'Always use', first: 1, last: 2 }),
    ).resolves.toMatchObject([{ fact: text }]);
  });

  it('rechecks a rule preceded by a separate question', async () => {
    await expect(
      select(['Who is on call? Always use UTC for timestamps.'], {
        signal: 'Always use',
        first: 1,
        last: 2,
      }),
    ).resolves.toBeUndefined();
  });

  it('checks permission requests before and after a selected duration', async () => {
    const duration = '有效期默认四周。';
    const request = '请请求部署权限。';
    await expect(
      select([duration, request], { signal: '有效期' }),
    ).resolves.toEqual([]);
    await expect(
      select([request, '本组先看标签。' + duration], {
        id: 2,
        first: 2,
        last: 2,
        signal: '有效期',
      }),
    ).resolves.toEqual([]);
    await expect(
      select(
        [
          'The token is valid for 30 days.',
          'Please request write access to staging.',
        ],
        { signal: 'valid for' },
      ),
    ).resolves.toBeUndefined();
    await expect(
      select(['申请预览权限后有效期默认一周。'], { signal: '有效期' }),
    ).resolves.toBeUndefined();
  });

  it('checks personal scope across separate user messages', async () => {
    await expect(
      select(
        ['I work across all projects.', 'Monthly reports always hide prices.'],
        { id: 2, signal: 'always hide' },
      ),
    ).resolves.toBeUndefined();
  });

  it('checks conflicting values even with different evidence phrases', async () => {
    await expect(
      select(
        [
          'For every release use the blue checklist.',
          'For every release use the green checklist.',
        ],
        { signal: 'For every release' },
        { id: 2, signal: 'For every release use' },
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

  it.each([
    [
      'Always use the blue checklist for staging.',
      'Never use the blue checklist for staging.',
    ],
    [
      'Release blue checklist for staging builds.',
      'Staging builds use a green checklist for release.',
    ],
  ])('rechecks conflicting instructions: %s / %s', async (first, second) => {
    await expect(
      select(
        [first, second],
        { signal: 'blue' },
        { id: 2, signal: second.includes('blue') ? 'blue' : 'green' },
      ),
    ).resolves.toBeUndefined();
  });

  it('checks conflicting predicates even with the same leading polarity', async () => {
    await expect(
      select(
        [
          'Always enable remote logging for production services.',
          'Always disable remote logging for production services.',
        ],
        { signal: 'enable' },
        { id: 2, signal: 'disable' },
      ),
    ).resolves.toBeUndefined();
  });

  it.each([
    'Always log staging errors, warnings, etc.',
    'Always retain logs in the U.S.',
    'Always report latency in ms.',
    'Always ship returns to 28 Lakeview Dr.',
    'Never page Martin Luther King Jr.',
  ])(
    'keeps a temporary operation out of a rule ending in an abbreviation: %s',
    async (fact) => {
      await expect(
        select([fact + ' Delete the temporary build directory.'], {
          signal: fact.split(' ')[1],
          first: 1,
          last: 1,
        }),
      ).resolves.toMatchObject([{ fact }]);
    },
  );

  it('rechecks a selector boundary between a title and a name', async () => {
    const fact = 'Never page Mr. Lee during releases.';
    await expect(
      select([fact], { signal: 'Never page', first: 1, last: 1 }),
    ).resolves.toBeUndefined();
  });

  it('rechecks a standing instruction selected with a one-off operation', async () => {
    await expect(
      select(
        [
          'Always run tests before merging. Delete the temporary build directory.',
        ],
        { signal: 'Always run', first: 1, last: 2 },
      ),
    ).resolves.toBeUndefined();
  });

  it('checks a personal cross-project scope across a one-off task', async () => {
    await expect(
      select(
        [
          'I work across every project.',
          'Check the build.',
          'Monthly reports always hide prices.',
        ],
        { id: 3, signal: 'always hide' },
      ),
    ).resolves.toBeUndefined();
  });

  it('retains the previous message scope when the rule follows an introduction', async () => {
    await expect(
      select(
        [
          'I work across all projects.',
          'For our billing process, there are two standing rules. Monthly reports always hide prices.',
        ],
        { id: 2, signal: 'always hide', first: 2, last: 2 },
      ),
    ).resolves.toBeUndefined();
  });
  it('does not treat the duration of a one-time grant as a rule', async () => {
    await expect(
      select(
        ['Allow me read access to the repository.', 'Valid for 30 days.'],
        { id: 2, signal: 'Valid for' },
      ),
    ).resolves.toEqual([]);
  });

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
