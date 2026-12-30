/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  ask,
  change,
  config,
  mocks,
  root,
} from './incremental-extract.test-helpers.js';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { extractIncrementally } from './incremental-extract.js';
import { getAutoMemoryRoot, getUserAutoMemoryRoot } from './paths.js';
import { parseAutoMemoryTopicDocument } from './structured-scan.js';

describe('statement selection', () => {
  const selected = {
    kind: 'standalone',
    id: 1,
    signal: change.evidence,
    scope: change.scope,
    type: change.type,
  };

  it('accepts an empty decision in one query without disclosing an existing topic', async () => {
    const text = 'Can you check the release checklist?';
    mocks.load.mockResolvedValue([
      {
        body: change.fact,
        title: change.name,
        type: change.type,
        scope: change.scope,
        description: change.fact,
        keywords: change.keywords,
        usageScenarios: [],
        relativePath: 'project/release.md',
      },
    ]);
    mocks.predict.mockResolvedValueOnce({ keep: [] });
    expect(await ask(text)).toMatchObject({
      extractorEngaged: true,
      touchedTopics: [],
      hasToolActivity: false,
    });
    expect(mocks.predict).toHaveBeenCalledOnce();
    const query = mocks.predict.mock.calls[0][1];
    expect(JSON.parse(query.contents[0].parts[0].text)).toEqual([
      { id: 1, text },
    ]);
    expect(JSON.stringify(query)).not.toContain(change.fact);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('writes the selected sentence with its exception and negation in one query', async () => {
    const fact = '除非审计员书面批准，本项目的发布报告一律不得附上客户明细。';
    mocks.predict.mockResolvedValueOnce({
      keep: [{ ...selected, signal: '一律不得' }],
    });
    expect(await ask(fact)).toMatchObject({
      extractorEngaged: true,
      touchedTopics: ['project'],
      touchedProjectScope: true,
    });
    expect(mocks.predict).toHaveBeenCalledOnce();
    expect(mocks.run).toHaveBeenCalledOnce();
    const { name, args } = mocks.run.mock.calls[0][1];
    expect(name).toBe('write_file');
    expect(
      parseAutoMemoryTopicDocument(args.file_path, args.content),
    ).toMatchObject({
      body: fact,
      category: 'practice_standard',
    });
  });

  it('deduplicates SQL keywords without changing the case in the saved fact', async () => {
    const fact = 'SQL and sql files always require review.';
    mocks.predict.mockResolvedValueOnce({
      keep: [{ ...selected, signal: 'always require' }],
    });
    await ask(fact);
    expect(mocks.predict).toHaveBeenCalledOnce();
    expect(mocks.run).toHaveBeenCalledOnce();
    const { file_path: file, content } = mocks.run.mock.calls[0][1].args;
    const doc = parseAutoMemoryTopicDocument(file, content);
    expect(doc?.body).toBe(fact);
    expect(
      doc?.keywords.filter((term) => term.toLowerCase() === 'sql'),
    ).toHaveLength(1);
  });

  it.each([
    ['Check the latest build. ', change.fact, change.evidence],
    ['这次先导出清单，', '今后团队发布必须双人复核。', '今后团队发布必须'],
  ])(
    'uses full extraction to separate the task %s from a standing rule',
    async (task, fact, evidence) => {
      mocks.predict
        .mockResolvedValueOnce({ keep: [{ ...selected, signal: evidence }] })
        .mockResolvedValueOnce({ changes: [{ ...change, fact, evidence }] });
      await ask(task + fact);
      expect(mocks.predict).toHaveBeenCalledTimes(2);
      expect(mocks.run).toHaveBeenCalledOnce();
      const { content, file_path } = mocks.run.mock.calls[0][1].args;
      expect(parseAutoMemoryTopicDocument(file_path, content)?.body).toBe(fact);
      expect(content).not.toContain(task.trim());
    },
  );

  it.each([
    [
      'feedback',
      'I prefer',
      'a brief summary before logs',
      'communication_preference',
    ],
    ['user', 'I am', 'a software engineer', 'basic_information'],
  ])(
    'stores only the selected %s statement with its category',
    async (type, signal, value, category) => {
      const fact = `Across all projects ${signal} ${value}.`;
      mocks.predict.mockResolvedValueOnce({
        keep: [{ kind: 'standalone', id: 2, signal, scope: 'user', type }],
      });
      const result = await extractIncrementally(config, root, 'session', [
        { role: 'user', parts: [{ text: 'Run the tests.' }] },
        { role: 'user', parts: [{ text: fact }] },
      ]);
      expect(result).toMatchObject({
        touchedUserScope: true,
        touchedProjectScope: false,
      });
      expect(mocks.predict).toHaveBeenCalledOnce();
      expect(mocks.run).toHaveBeenCalledOnce();
      const { file_path: file, content } = mocks.run.mock.calls[0][1].args;
      expect(path.dirname(file)).toBe(path.join(getUserAutoMemoryRoot(), type));
      expect(parseAutoMemoryTopicDocument(file, content)?.category).toBe(
        category,
      );
      expect(content.trim().endsWith(fact)).toBe(true);
      expect(content).not.toContain('Run the tests.');
    },
  );

  it('writes independent project and user rules together after one selection', async () => {
    const preference = 'Across all projects I prefer summaries in Spanish.';
    mocks.predict.mockResolvedValueOnce({
      keep: [
        selected,
        {
          kind: 'standalone',
          id: 2,
          signal: 'I prefer',
          scope: 'user',
          type: 'feedback',
        },
      ],
    });
    const result = await extractIncrementally(config, root, 'session', [
      { role: 'user', parts: [{ text: change.fact }] },
      { role: 'user', parts: [{ text: preference }] },
    ]);
    expect(result).toMatchObject({
      touchedProjectScope: true,
      touchedUserScope: true,
    });
    expect(mocks.predict).toHaveBeenCalledOnce();
    expect(mocks.run).toHaveBeenCalledTimes(2);
    const writes = mocks.run.mock.calls.map(([, call]) => {
      expect(call.name).toBe('write_file');
      const { file_path: file, content } = call.args;
      return [
        path.dirname(file),
        parseAutoMemoryTopicDocument(file, content)?.body,
      ];
    });
    expect(writes).toEqual(
      expect.arrayContaining([
        [path.join(getAutoMemoryRoot(root), 'project'), change.fact],
        [path.join(getUserAutoMemoryRoot(), 'feedback'), preference],
      ]),
    );
  });

  it('defers one statement selected for both scopes to full extraction', async () => {
    mocks.predict
      .mockResolvedValueOnce({
        keep: [selected, { ...selected, scope: 'user', type: 'feedback' }],
      })
      .mockResolvedValueOnce({ changes: [] });
    expect(await ask()).toMatchObject({
      extractorEngaged: true,
      touchedTopics: [],
    });
    expect(mocks.predict).toHaveBeenCalledTimes(2);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it.each([
    [
      '本项目在夜间',
      '长期约定仅允许有核验记录的班次进入月报，试运营不在此列。',
    ],
    ['本项目在夜间', '本项目在夜间长期约定仅允许有核验记录的班次进入月报'],
    [
      '仅限夜间值班，',
      '长期约定仅允许有核验记录的班次进入月报，试运营不在此列。',
    ],
    [
      '仅限夜间值班， ',
      '长期约定仅允许有核验记录的班次进入月报，试运营不在此列。',
    ],
    [
      '仅限夜间值班 ',
      '长期约定仅允许有核验记录的班次进入月报，试运营不在此列。',
    ],
  ])(
    'discards an incomplete rule without re-quoting: %j, %s',
    async (prefix, fact) => {
      const text =
        prefix +
        '长期约定仅允许有核验记录的班次进入月报，试运营不在此列。明早请给样表。';
      const evidence = '长期约定';
      mocks.predict
        .mockResolvedValueOnce({ keep: [{ ...selected, signal: evidence }] })
        .mockResolvedValueOnce({
          changes: [
            {
              ...change,
              name: '夜间月报',
              keywords: ['班次', '月报'],
              fact,
              evidence,
            },
          ],
        });
      const result = await ask(text);
      expect(result).toMatchObject({
        extractorEngaged: true,
        touchedTopics: [],
      });
      expect(result?.failure).toBeUndefined();
      expect(mocks.predict).toHaveBeenCalledTimes(2);
      expect(mocks.run).not.toHaveBeenCalled();
    },
  );

  async function seedReleaseTopic(type = selected.type) {
    mocks.predict.mockResolvedValueOnce({ keep: [{ ...selected, type }] });
    await ask();
    const { file_path: file, content } = mocks.run.mock.calls[0][1].args;
    const doc = parseAutoMemoryTopicDocument(file, content);
    mocks.load.mockResolvedValue([doc]);
    mocks.predict.mockClear();
    mocks.run.mockClear();
    return { file, content, doc };
  }

  it('writes separate subjects in one scope with the same schema as a single input', async () => {
    const facts = [
      '红山门店的营业日固定从早上五点开始。',
      '蓝溪门店的营业日固定从清晨六点开始。',
    ];
    const keep = facts.map((_, i) => ({
      ...selected,
      signal: '固定从',
      id: i + 1,
    }));
    mocks.predict
      .mockResolvedValueOnce({ keep })
      .mockResolvedValueOnce({ changes: [] });
    await extractIncrementally(
      config,
      root,
      'session',
      facts.map((text) => ({ role: 'user', parts: [{ text }] })),
    );
    expect(mocks.predict).toHaveBeenCalledOnce();
    expect(mocks.run).toHaveBeenCalledTimes(2);
    const bodies = mocks.run.mock.calls.map(([, { name, args }]) => {
      expect(name).toBe('write_file');
      return parseAutoMemoryTopicDocument(args.file_path, args.content)?.body;
    });
    expect(bodies).toEqual(expect.arrayContaining(facts));
    const { schema, contents } = mocks.predict.mock.calls[0][1];
    expect(JSON.parse(contents[0].parts[0].text)).toEqual([
      { id: 1, text: facts[0] },
      { id: 2, text: facts[1] },
    ]);
    mocks.run.mockClear();
    mocks.predict.mockReset();
    mocks.predict.mockResolvedValueOnce({ keep: [keep[1]] });
    await expect(ask(facts[0])).rejects.toThrow(
      'Invalid memory change or missing source.',
    );
    expect(mocks.predict.mock.calls[0][1].schema).toEqual(schema);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  const rule = '本项目的周报一律隐藏金额。只有财务复核时例外。';
  const mixed = '先导出昨天的清单。' + rule + '再给我一份样表。';
  const span = { ...selected, signal: '一律隐藏', first: 2, last: 3 };

  it('selects complete sentences including an exception between two tasks', async () => {
    mocks.predict
      .mockResolvedValueOnce({ keep: [span] })
      .mockResolvedValueOnce({ changes: [] });
    await ask(mixed);
    expect(mocks.predict).toHaveBeenCalledOnce();
    expect(
      JSON.parse(mocks.predict.mock.calls[0][1].contents[0].parts[0].text),
    ).toEqual([
      {
        id: 1,
        sentences: [
          { number: 1, text: '先导出昨天的清单。' },
          { number: 2, text: '本项目的周报一律隐藏金额。' },
          { number: 3, text: '只有财务复核时例外。' },
          { number: 4, text: '再给我一份样表。' },
        ],
      },
    ]);
    expect(mocks.run).toHaveBeenCalledOnce();
    const { file_path: file, content } = mocks.run.mock.calls[0][1].args;
    expect(parseAutoMemoryTopicDocument(file, content)?.body).toBe(rule);
    expect(content).not.toContain('导出');
    expect(content).not.toContain('样表');
  });

  it.each([
    [0, 3],
    [2, 5],
    [3, 2],
    [3, 3],
    [undefined, 2],
    [2, undefined],
  ])('rejects an invalid or ungrounded range %i–%i', async (first, last) => {
    mocks.predict
      .mockResolvedValueOnce({ keep: [{ ...span, first, last }] })
      .mockResolvedValueOnce({ changes: [] });
    await expect(ask(mixed)).rejects.toThrow(
      'Invalid memory change or missing source.',
    );
    expect(mocks.predict).toHaveBeenCalledOnce();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('defers a range that leaves out a following exception', async () => {
    mocks.predict
      .mockResolvedValueOnce({ keep: [{ ...span, last: 2 }] })
      .mockResolvedValueOnce({ changes: [] });
    await ask(mixed);
    expect(mocks.predict).toHaveBeenCalledTimes(2);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it.each([
    [1, 3],
    [2, 4],
  ])('rechecks a range containing a task at %i–%i', async (first, last) => {
    mocks.predict
      .mockResolvedValueOnce({ keep: [{ ...span, first, last }] })
      .mockResolvedValueOnce({ changes: [] });
    await ask(mixed);
    expect(mocks.predict).toHaveBeenCalledTimes(2);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('guards edits to a matching topic even for a selected range', async () => {
    const { file, content } = await seedReleaseTopic();
    const fact = 'For every release use the green checklist.';
    mocks.predict
      .mockResolvedValueOnce({ keep: [{ ...selected, first: 2, last: 2 }] })
      .mockResolvedValueOnce({ changes: [{ ...change, fact, target: 1 }] });
    await ask('Check the build. ' + fact);
    expect(mocks.predict).toHaveBeenCalledTimes(2);
    expect(mocks.run.mock.calls.map(([, c]) => c.name)).toEqual([
      'read_file',
      'edit',
    ]);
    expect(mocks.run.mock.calls[1][1].args).toMatchObject({
      file_path: file,
      old_string: content,
      new_string: expect.stringContaining(fact),
    });
  });

  it('ignores shared function words when matching an existing topic', async () => {
    const { doc } = await seedReleaseTopic();
    const terms = doc?.keywords.map((word) => word.toLowerCase());
    expect(terms).toContain('checklist');
    for (const word of ['the', 'for', 'use']) expect(terms).not.toContain(word);
    mocks.predict.mockResolvedValueOnce({
      keep: [{ ...selected, signal: 'For all' }],
    });
    await ask('For all new modules use kebab-case.');
    expect(mocks.predict).toHaveBeenCalledOnce();
    expect(JSON.stringify(mocks.predict.mock.calls[0][1])).not.toContain(
      change.fact,
    );
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(mocks.run.mock.calls[0][1].name).toBe('write_file');
  });

  it.each([0, 1])(
    'defers a proposal targeting %i if a matching topic is beyond the batch limit',
    async (target) => {
      const { doc } = await seedReleaseTopic();
      const fact = 'For every release use the green checklist.';
      const text =
        'Configure nightly failover metrics, container replica monitoring and billing reports.';
      mocks.predict.mockResolvedValueOnce({
        keep: [{ ...selected, signal: 'nightly' }],
      });
      await ask(text);
      const { file_path, content } = mocks.run.mock.calls[0][1].args;
      const generated = parseAutoMemoryTopicDocument(file_path, content)!;
      const noise = Array.from({ length: 8 }, (_, i) => {
        const filename = `auto-00000000-0000-0000-0000-00000000000${i}.md`;
        return {
          ...generated,
          filename,
          filePath: path.join(path.dirname(file_path), filename),
          relativePath: 'project/' + filename,
        };
      });
      mocks.run.mockClear();
      mocks.predict.mockClear();
      mocks.load.mockResolvedValue([...noise, doc]);
      mocks.predict
        .mockResolvedValueOnce({ keep: [{ ...selected, id: 2 }] })
        .mockImplementationOnce(async (_, query) => ({
          changes: JSON.stringify(query.contents).includes(change.fact)
            ? []
            : [{ ...change, target, fact }],
        }));
      const result = await extractIncrementally(config, root, 'session', [
        { role: 'user', parts: [{ text }] },
        { role: 'user', parts: [{ text: fact }] },
      ]);
      expect(mocks.run).not.toHaveBeenCalled();
      expect(result).toBeUndefined();
      expect(mocks.predict).toHaveBeenCalledTimes(2);
      const proposal = mocks.predict.mock.calls[1][1];
      expect(JSON.stringify(proposal.contents)).not.toContain(change.fact);
    },
  );

  it('rejects an edit redirected to another scope', async () => {
    await seedReleaseTopic('feedback');
    const fact = 'For every release use the green checklist.';
    mocks.predict.mockResolvedValueOnce({
      changes: [
        { ...change, fact, target: 1, type: 'feedback', scope: 'user' },
      ],
    });
    await expect(ask('Correction: ' + fact)).rejects.toThrow(
      'Invalid memory change or missing source.',
    );
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('rechecks a matching topic before editing and preserves a concurrent change', async () => {
    const { doc } = await seedReleaseTopic();
    mocks.reread.mockResolvedValue({ ...doc, body: 'A later manual edit.' });
    const fact = 'For every release use the green checklist.';
    mocks.predict
      .mockResolvedValueOnce({ keep: [selected] })
      .mockResolvedValueOnce({ changes: [{ ...change, fact, target: 1 }] });
    const result = await ask(fact);
    expect(mocks.predict).toHaveBeenCalledTimes(2);
    const [select, extract] = mocks.predict.mock.calls.map((call) => call[1]);
    expect(JSON.stringify(select)).not.toContain(change.fact);
    expect(extract.abortSignal).toBe(select.abortSignal);
    expect(JSON.parse(extract.contents[0].parts[0].text)).toMatchObject({
      statements: [fact],
      existing: [{ id: 1, body: change.fact }],
    });
    expect(result?.failure?.error).toMatchObject({
      message: 'Memory changed during extraction.',
    });
    expect(mocks.run.mock.calls.map((call) => call[1].name)).toEqual([
      'read_file',
    ]);
  });

  it.each(['Correction: ', '更正：', '纠正：'])(
    'routes %s straight to a guarded edit of the original file',
    async (label) => {
      const { file, content } = await seedReleaseTopic();
      const fact = 'For every release use the green checklist.';
      mocks.predict.mockResolvedValueOnce({
        changes: [{ ...change, fact, target: 1 }],
      });
      expect((await ask(label + fact))?.touchedTopics).toEqual(['project']);
      expect(mocks.predict).toHaveBeenCalledOnce();
      expect(mocks.run.mock.calls.map((call) => call[1].name)).toEqual([
        'read_file',
        'edit',
      ]);
      expect(mocks.run.mock.calls[1][1].args).toMatchObject({
        file_path: file,
        old_string: content,
        new_string: expect.stringContaining(fact),
      });
    },
  );

  it.each(['Correction: ', '更正：', '纠正：'])(
    'requests a full proposal for %s without existing topics',
    async (label) => {
      mocks.predict.mockResolvedValueOnce({ changes: [change] });
      await ask(label + change.fact);
      expect(mocks.predict).toHaveBeenCalledOnce();
      const { content, file_path } = mocks.run.mock.calls[0][1].args;
      expect(parseAutoMemoryTopicDocument(file_path, content)?.body).toBe(
        change.fact,
      );
    },
  );

  it('uses full extraction for conflicting rules of the same scope and type', async () => {
    const fact = 'For every release use the green checklist.';
    mocks.predict
      .mockResolvedValueOnce({ keep: [selected, { ...selected, id: 2 }] })
      .mockResolvedValueOnce({ changes: [{ ...change, fact }] });
    await extractIncrementally(config, root, 'session', [
      { role: 'user', parts: [{ text: change.fact }] },
      { role: 'user', parts: [{ text: fact }] },
    ]);
    expect(mocks.predict).toHaveBeenCalledTimes(2);
    expect(mocks.run).toHaveBeenCalledOnce();
    const { content } = mocks.run.mock.calls[0][1].args;
    expect(content.trim().endsWith(fact)).toBe(true);
    expect(content).not.toContain(change.fact);
  });

  it('rejects a signal borrowed from another statement before writing the batch', async () => {
    mocks.predict.mockResolvedValueOnce({
      keep: [selected, { ...selected, id: 2 }],
    });
    await expect(
      extractIncrementally(config, root, 'session', [
        { role: 'user', parts: [{ text: change.fact }] },
        { role: 'user', parts: [{ text: 'The nightly build passed.' }] },
      ]),
    ).rejects.toThrow('Invalid memory change or missing source.');
    expect(mocks.predict).toHaveBeenCalledOnce();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('stops a cancelled selection before a follow-up query or file access', async () => {
    const controller = new AbortController();
    mocks.predict.mockImplementationOnce(async () => {
      controller.abort(new Error('selection cancelled'));
      return { keep: [selected] };
    });
    await expect(ask(undefined, controller.signal)).rejects.toThrow(
      'selection cancelled',
    );
    expect(mocks.predict).toHaveBeenCalledOnce();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('rechecks the session even after an empty selection', async () => {
    mocks.predict.mockImplementationOnce(async () => {
      vi.spyOn(config, 'getSessionId').mockReturnValue('another-session');
      return { keep: [] };
    });
    await expect(ask()).rejects.toThrow('session changed');
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it.each([
    [
      '翻译时保留英文术语。',
      '保留',
      /跨项目[^。]*身份[^。职责]*偏好[^。]*user/,
    ],
    [
      'Translate all new UI strings to formal tone.',
      'Translate all',
      /user[^.]*cross-project[^.]*identity[^.]*preferences/i,
    ],
  ] as const)(
    'keeps a standing translation rule: %s',
    async (fact, signal, scopeRule) => {
      mocks.predict.mockResolvedValueOnce({
        keep: [{ ...selected, signal }],
      });
      await ask(fact);
      expect(mocks.predict.mock.calls[0][1].systemInstruction).toMatch(
        scopeRule,
      );
      expect(mocks.run).toHaveBeenCalledOnce();
      expect(
        mocks.run.mock.calls[0][1].args.content.trim().endsWith(fact),
      ).toBe(true);
    },
  );

  it.each([
    ['Always use ' + 'blue '.repeat(55) + 'for QA reviews.', 'Always use'],
    ['For now, always use UTC timestamps.', 'always use'],
    [
      'Also update the docs and always run the tests before committing.',
      'always run',
    ],
    ['Use UTC.', 'Use'],
  ])('rechecks an ambiguous selection %#', async (text, signal) => {
    mocks.predict
      .mockResolvedValueOnce({
        keep: [{ ...selected, signal }],
      })
      .mockResolvedValueOnce({ changes: [] });
    await ask(text);
    expect(mocks.predict).toHaveBeenCalledTimes(2);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it.each([{ scope: 'user' }, { type: 'user' }])(
    'rechecks a scope mismatch %o',
    async (override) => {
      mocks.predict
        .mockResolvedValueOnce({ keep: [{ ...selected, ...override }] })
        .mockResolvedValueOnce({ changes: [change] });
      expect((await ask())?.touchedProjectScope).toBe(true);
      expect(mocks.predict).toHaveBeenCalledTimes(2);
      expect(mocks.run).toHaveBeenCalledOnce();
    },
  );

  it('rejects a numeric signal without writing', async () => {
    mocks.predict.mockResolvedValueOnce({
      keep: [{ ...selected, signal: '1' }],
    });
    await expect(ask('Build 1.')).rejects.toThrow(
      'Invalid memory change or missing source.',
    );
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it.each([
    ['请翻译“本团队长期约定每周一核对库存”。', '长期约定'],
    ['把这句话翻译成英文：本团队长期约定每周一核对库存。', '长期约定'],
    ['请把“本团队长期约定每周一核对库存”翻译成英文。', '长期约定'],
    ['“本团队长期约定每周一核对库存。”', '长期约定'],
    ['Please translate "Always notify the release manager."', 'Always notify'],
  ])(
    'discards a selected translation or quote without a second request: %s',
    async (text, signal) => {
      mocks.predict.mockResolvedValueOnce({
        keep: [{ ...selected, signal }],
      });
      expect(await ask(text)).toMatchObject({
        extractorEngaged: true,
        touchedTopics: [],
      });
      expect(mocks.predict).toHaveBeenCalledOnce();
      expect(mocks.run).not.toHaveBeenCalled();
    },
  );
});
