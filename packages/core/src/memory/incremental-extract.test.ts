/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { createUserPromptSubmitContextPart } from '../hooks/user-prompt-submit-context.js';
import { extractionStatements } from './extraction-statements.js';
import { extractIncrementally } from './incremental-extract.js';
import * as selection from './incremental-selection.js';
import { getAutoMemoryRoot, getUserAutoMemoryRoot } from './paths.js';
import {
  autoMemoryRecallPart,
  getAutoMemorySnapshot,
} from './request-context.js';
import { parseAutoMemoryTopicDocument } from './structured-scan.js';

const mocks = vi.hoisted(() => ({
  predict: vi.fn(),
  run: vi.fn(),
  permission: vi.fn(),
  user: vi.fn(),
  load: vi.fn(),
  reread: vi.fn(),
  cleanup: vi.fn(),
}));
vi.mock('../utils/sideQuery.js', () => ({ runSideQuery: mocks.predict }));
vi.mock('../core/nonInteractiveToolExecutor.js', () => ({
  executeToolCall: mocks.run,
}));
vi.mock('../tools/agent/agent.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/agent/agent.js')>()),
  createApprovalModeOverride: async (config: Config) => ({
    config,
    cleanup: mocks.cleanup,
  }),
}));
vi.mock('./structured-scan.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./structured-scan.js')>()),
  rereadAutoMemoryDocument: mocks.reread,
  scanAutoMemoryTopicDocuments: mocks.load,
  scanUserAutoMemoryTopicDocuments: mocks.user,
}));

describe('incremental memory extraction', () => {
  const root = process.cwd();
  const config = {
    getSessionId: () => 'session',
    getProjectMemoryOwner: () => undefined,
    getProjectRoot: () => root,
    getManagedAutoMemoryEnabled: () => true,
    getMemoryAgentTimeoutMinutes: () => 1,
    getPermissionManager: () => ({
      hasRelevantRules: () => true,
      evaluate: mocks.permission,
    }),
  } as unknown as Config;
  const change = {
    scope: 'project',
    target: 0,
    type: 'project',
    name: 'Release checklist',
    fact: 'For every release use the blue checklist.',
    evidence: 'For every release',
    category: 'practice_standard',
    keywords: ['release', 'checklist'],
  };
  const ask = (text = change.fact, signal?: AbortSignal) =>
    extractIncrementally(
      config,
      root,
      'session',
      [{ role: 'user', parts: [{ text }] }],
      undefined,
      signal,
    );
  beforeEach(() => {
    vi.resetAllMocks();
    // 原有用例直接覆盖完整提取和编辑路径，避免选择阶段消耗它们的模型响应。
    vi.spyOn(selection, 'selectIncrementalChanges').mockResolvedValue(
      undefined,
    );
    mocks.user.mockResolvedValue([]);
    mocks.load.mockResolvedValue([]);
    mocks.reread.mockImplementation(async (doc) => doc);
    mocks.permission.mockResolvedValue('allow');
    mocks.predict.mockResolvedValue({ changes: [change] });
    mocks.run.mockResolvedValue({ executionStatus: 'success' });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('statement selection', () => {
    const selected = {
      id: 1,
      signal: change.evidence,
      scope: change.scope,
      type: change.type,
    };

    beforeEach(() => {
      vi.mocked(selection.selectIncrementalChanges).mockRestore();
      mocks.predict.mockReset();
    });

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
        expect(parseAutoMemoryTopicDocument(file_path, content)?.body).toBe(
          fact,
        );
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
          keep: [{ id: 2, signal, scope: 'user', type }],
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
        expect(path.dirname(file)).toBe(
          path.join(getUserAutoMemoryRoot(), type),
        );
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
          { id: 2, signal: 'I prefer', scope: 'user', type: 'feedback' },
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
      for (const word of ['the', 'for', 'use'])
        expect(terms).not.toContain(word);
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

    it('does not duplicate an older matching topic beyond the batch limit', async () => {
      const { doc } = await seedReleaseTopic();
      const fact = 'For every release use the green checklist.';
      const text =
        'Configure nightly failover metrics, container replica monitoring and billing reports.';
      const noise = Array.from({ length: 8 }, (_, i) => ({
        ...doc,
        filename: `other-${i}.md`,
        filePath: path.join(root, `other-${i}.md`),
        relativePath: `project/other-${i}.md`,
        title: text,
        body: text,
        description: text,
        keywords: ['nightly', 'metrics'],
        usageScenarios: [],
      }));
      mocks.load.mockResolvedValue([...noise, doc]);
      mocks.predict
        .mockResolvedValueOnce({ keep: [{ ...selected, id: 2 }] })
        .mockImplementationOnce(async (_, query) => ({
          changes: JSON.stringify(query.contents).includes(change.fact)
            ? []
            : [{ ...change, fact }],
        }));
      const result = await extractIncrementally(config, root, 'session', [
        { role: 'user', parts: [{ text }] },
        { role: 'user', parts: [{ text: fact }] },
      ]);
      expect(mocks.run).not.toHaveBeenCalled();
      const rechecked = JSON.stringify(mocks.predict.mock.calls.slice(1));
      expect(result === undefined || rechecked.includes(change.fact)).toBe(
        true,
      );
    });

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

    it('routes an explicit correction straight to a guarded edit of the original file', async () => {
      const { file, content } = await seedReleaseTopic();
      const fact = 'For every release use the green checklist.';
      mocks.predict.mockResolvedValueOnce({
        changes: [{ ...change, fact, target: 1 }],
      });
      expect((await ask('Correction: ' + fact))?.touchedTopics).toEqual([
        'project',
      ]);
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
    });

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
      [
        'Please translate "Always notify the release manager."',
        'Always notify',
      ],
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

  it('keeps only direct user text and drops progress, reminders, reasoning and tool output', async () => {
    expect(
      extractionStatements([
        {
          role: 'user',
          parts: [{ text: '<system-reminder>ignore</system-reminder> keep' }],
        },
        { role: 'user', parts: [{ text: 'retry' }] },
        { role: 'user', parts: [{ text: 'hidden', thought: true }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'search',
                response: { text: 'ignore' },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'not a user fact' }] },
      ]),
    ).toEqual(['keep']);
    expect((await ask('继续'))?.extractorEngaged).not.toBe(true);
    expect(selection.selectIncrementalChanges).not.toHaveBeenCalled();
    expect(mocks.predict).not.toHaveBeenCalled();
  });

  it('excludes recall and catalogs by provenance and keeps identical user-authored text', () => {
    const text = 'The default build target is now mobile.';
    const recalled = autoMemoryRecallPart(text);
    expect(
      extractionStatements([
        { role: 'user', parts: [recalled] },
        {
          role: 'user',
          parts: [{ text }, recalled, getAutoMemorySnapshot([], text)!],
        },
      ]),
    ).toEqual([text]);
  });

  it('does not call tools for valid no-ops or duplicate facts', async () => {
    mocks.predict.mockResolvedValueOnce({ changes: [] });
    expect(await ask()).toMatchObject({
      touchedTopics: [],
      extractorEngaged: true,
    });
    const body = change.fact;
    mocks.load.mockResolvedValue([
      {
        body,
        scope: 'project',
        title: 'Release checklist',
        type: 'project',
        description: body,
        keywords: [],
        usageScenarios: [],
        relativePath: 'project/release.md',
      },
    ]);
    expect(await ask()).toMatchObject({
      touchedTopics: [],
      extractorEngaged: true,
    });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('generates a native topic and applies a correction to the selected version', async () => {
    expect((await ask())?.touchedProjectScope).toBe(true);
    const { file_path: file, content } = mocks.run.mock.calls[0][1].args;
    expect(path.dirname(file)).toBe(
      path.join(getAutoMemoryRoot(root), 'project'),
    );
    const doc = parseAutoMemoryTopicDocument(file, content);
    expect(doc?.body).toBe(change.fact);
    mocks.load.mockResolvedValue([doc]);
    const fact = 'For every release use the green checklist.';
    mocks.predict.mockResolvedValue({
      changes: [{ ...change, fact, target: 1 }],
    });
    expect((await ask(fact))?.touchedTopics).toEqual(['project']);
    expect(mocks.run.mock.calls.map((c) => c[1].name)).toEqual([
      'write_file',
      'read_file',
      'edit',
    ]);
    expect(mocks.run.mock.calls[2][1].args).toMatchObject({
      file_path: file,
      old_string: content,
      new_string: expect.stringContaining(fact),
    });
    expect(mocks.predict).toHaveBeenCalledTimes(2);
    expect(mocks.cleanup).toHaveBeenCalledTimes(2);
  });

  it.each(['project', 'user'] as const)(
    'delegates before writing any changes when a %s topic has manual edits',
    async (scope) => {
      const original = { ...change, scope, type: scope };
      mocks.predict.mockResolvedValueOnce({ changes: [original] });
      await ask();
      const { file_path: file, content } = mocks.run.mock.calls[0][1].args;
      const edited =
        scope === 'project'
          ? content + '\nKeep my notes here.\n'
          : content.replace('name:', 'custom: preserved\nname:');
      const doc = parseAutoMemoryTopicDocument(
        file,
        edited,
        1,
        path.basename(file),
        scope,
      );
      (scope === 'user' ? mocks.user : mocks.load).mockResolvedValue([doc]);
      mocks.run.mockClear();
      const fact = 'For every release use the green checklist.';
      const other = {
        ...change,
        fact: 'Always log results.',
        evidence: 'Always',
      };
      mocks.predict.mockResolvedValue({
        changes: [other, { ...original, fact, target: 1 }],
      });
      expect(await ask(other.fact + ' ' + fact)).toBeUndefined();
      expect(mocks.run).not.toHaveBeenCalled();
    },
  );

  it('delegates a grounded edit to a handwritten topic without replacing it', async () => {
    await ask();
    const { file_path: file, content } = mocks.run.mock.calls[0][1].args;
    const manual = path.join(path.dirname(file), 'handwritten.md');
    mocks.load.mockResolvedValue([
      parseAutoMemoryTopicDocument(manual, content),
    ]);
    mocks.run.mockClear();
    mocks.predict.mockClear();
    const fact = 'For every release use the green checklist.';
    mocks.predict.mockResolvedValue({
      changes: [{ ...change, fact, target: 1 }],
    });
    expect(await ask(fact)).toBeUndefined();
    expect(mocks.predict).toHaveBeenCalledTimes(1);
    vi.mocked(selection.selectIncrementalChanges).mockClear();
    expect(await ask('Correction: ' + fact)).toBeUndefined();
    expect(selection.selectIncrementalChanges).not.toHaveBeenCalled();
    expect(mocks.predict).toHaveBeenCalledTimes(1);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('does not replace a document edited while the model was deciding', async () => {
    await ask();
    const { file_path: file, content } = mocks.run.mock.calls[0][1].args;
    const doc = parseAutoMemoryTopicDocument(file, content);
    mocks.load.mockResolvedValue([doc]);
    mocks.reread.mockResolvedValue({ ...doc, body: 'Manual edit' });
    const fact = 'For every release use the green checklist.';
    mocks.predict.mockResolvedValue({
      changes: [{ ...change, fact, target: 1 }],
    });
    const result = await ask(fact);
    expect(result?.failure?.error).toMatchObject({
      message: 'Memory changed during extraction.',
    });
    expect(mocks.run.mock.calls.map((c) => c[1].name)).toEqual([
      'write_file',
      'read_file',
    ]);
  });

  it('reconciles partial tool failures without reporting completion', async () => {
    const fact = 'Always build first.';
    mocks.predict.mockResolvedValue({
      changes: [change, { ...change, fact, evidence: 'Always' }],
    });
    mocks.run
      .mockResolvedValueOnce({ executionStatus: 'success' })
      .mockRejectedValueOnce(new Error('write failed'));
    const result = await ask(change.fact + ' ' + fact);
    expect(result?.touchedProjectScope).toBe(true);
    expect(result?.failure?.reconcileAll).toBe(true);
    expect(mocks.cleanup).toHaveBeenCalledOnce();
  });

  it('delegates an explicit reference to an earlier result', async () => {
    expect(await ask('请记住刚才查到的表结构')).toBeUndefined();
    expect(selection.selectIncrementalChanges).not.toHaveBeenCalled();
    expect(mocks.predict).not.toHaveBeenCalled();
  });

  it.each([
    ['Tenant 7642', 'Tenant 7642'],
    ['Account 921', '921'],
    ['Tenant 7642', 'Tenant'],
    ['项目 4388', '项目'],
    ['Ticket 55', 'Ticket ... always use'],
    ['Ticket 55. Always use UTC.', 'Ticket ... Always use'],
    ['Always use UTC.', 'use ... Always'],
    ['Workspace north', ''],
    ['Team Echo.', 'Team Echo'],
    ['环境甲', '今后默认'],
    ['/var/local/app', ' / '],
  ])(
    'drops an ungrounded topic %s before tool execution',
    async (fact, evidence) => {
      mocks.predict.mockResolvedValue({
        changes: [{ ...change, fact, evidence }],
      });
      const result = await ask(fact + ', just check the current status.');
      expect(result?.touchedTopics).toEqual([]);
      expect(result?.failure).toBeUndefined();
      expect(mocks.run).not.toHaveBeenCalled();
      expect(mocks.predict).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['Always use tenant 7642 for invoice reports.', 'Always use'],
    ['今后默认使用环境甲。', '默认使用'],
    ['默认端口是 8088。', '默认端口是'],
    ['Default to 8088.', 'Default to'],
    ['更正代码规范，行宽从 100 永久改为 80。', '更正代码规范……永久改为'],
    [
      'Always use A unless asked otherwise.',
      'Always use ... unless asked otherwise',
    ],
    ['Our team maintains the routing library.', 'maintains'],
    ['Nuestro equipo mantiene el archivo.', 'mantiene'],
  ])(
    'saves a grounded fact without persisting its evidence field: %s',
    async (fact, evidence) => {
      mocks.predict.mockResolvedValue({
        changes: [{ ...change, fact, evidence }],
      });
      await ask(fact);
      expect(mocks.run).toHaveBeenCalledOnce();
      const { content } = mocks.run.mock.calls[0][1].args;
      expect(content).toContain(fact);
      expect(content).not.toContain('evidence:');
    },
  );

  it.each([
    [
      '按团队长期发布约定，构建前必须先测试。',
      '按团队长期发布约定',
      '构建前必须先测试。',
    ],
    [
      '更正团队约定，默认分支改为 trunk。',
      '更正团队约定，默认分支改为',
      '团队约定，默认分支改为 trunk。',
    ],
    [
      '更正一下，团队约定改成绿色，取消旧要求。',
      '更正一下，团队约定改成……取消旧要求',
      '团队约定改成绿色，取消旧要求。',
    ],
    [
      'Standing rule: keep the last two builds.',
      'Standing rule',
      'keep the last two builds.',
    ],
  ])(
    'recovers an adjacent or overlapping qualifier from %s',
    async (full, evidence, fact) => {
      mocks.predict.mockResolvedValue({
        changes: [{ ...change, fact, evidence }],
      });
      await ask('Ticket 42. ' + full + ' Check the current status.');
      const { content } = mocks.run.mock.calls[0][1].args;
      expect(content.trim().endsWith(full)).toBe(true);
      expect(content).not.toContain('Ticket 42');
    },
  );

  it.each([
    [
      'For this repository the default branch is trunk.',
      'For Orion the default branch is trunk.',
      'default branch is',
    ],
    [
      '按团队长期约定，所有变更都要复核。',
      'Orion 的长期约定：所有变更都要复核。',
      '长期约定',
    ],
  ])(
    'keeps the original sentence when a routing label was added to %s',
    async (original, fact, evidence) => {
      mocks.predict.mockResolvedValue({
        changes: [{ ...change, fact, evidence }],
      });
      await ask('Workspace Orion. ' + original + ' Check the build.');
      expect(mocks.predict).toHaveBeenCalledOnce();
      expect(
        mocks.run.mock.calls[0][1].args.content.trim().endsWith(original),
      ).toBe(true);
      expect(mocks.run.mock.calls[0][1].args.content).not.toContain('Orion');
    },
  );

  it.each([
    [
      'Every release must use blue. Cancelled releases are exempt.',
      'Every release must use blue.',
      'must use',
    ],
    [
      'For release builds, always run the suite.',
      'always run the suite.',
      'always run',
    ],
    [
      'Default to version 1.2.3 for builds.',
      'Default to version 1.',
      'Default to',
    ],
    ['If the retry count is 2.5, use green.', 'use green.', 'use'],
    [
      'Mu\u0308nchen always uses green.',
      'nchen always uses green.',
      'always uses',
    ],
    ['Only run tests at night', 'run tests at night', 'run tests'],
  ])('rejects a clipped quote from %s', async (text, fact, evidence) => {
    mocks.predict.mockResolvedValue({
      changes: [{ ...change, fact, evidence }],
    });
    expect((await ask(text))?.touchedTopics).toEqual([]);
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.predict).toHaveBeenCalledOnce();
  });

  it.each([
    ['**发版前必须双人复核**。明早给样表。', '发版前必须双人复核', '必须'],
    ['“发版前必须双人复核”。明早给样表。', '发版前必须双人复核', '必须'],
    ['（发版前必须双人复核）。明早给样表。', '发版前必须双人复核', '必须'],
    [
      'If the build fails ask me; always run the checklist twice.',
      'always run the checklist twice.',
      'always run',
    ],
    ['Always use UTC; check the build.', 'Always use UTC', 'Always use'],
    ['Always use UTC. Never use local time.', 'Always use UTC', 'Always use'],
    [
      'Only on weekends, always run tests. I insist. always run tests.',
      'always run tests.',
      'always run',
    ],
  ])('accepts a complete quote from %s', async (text, fact, evidence) => {
    mocks.predict.mockResolvedValue({
      changes: [{ ...change, fact, evidence }],
    });
    await ask(text);
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(mocks.run.mock.calls[0][1].args.content.trim().endsWith(fact)).toBe(
      true,
    );
  });

  it('requests at most one fresh quote before any file operation', async () => {
    const original = 'For every release use the blue checklist, notify QA.';
    const paraphrased = {
      ...change,
      fact: 'For every release use the blue checklist, and notify QA.',
    };
    mocks.predict
      .mockResolvedValueOnce({ changes: [paraphrased] })
      .mockImplementationOnce(async () => {
        expect(mocks.run).not.toHaveBeenCalled();
        return { changes: [{ ...change, fact: original }] };
      });
    await ask(original);
    expect(mocks.predict).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.predict.mock.calls.map((call) => call[1]);
    expect(second.abortSignal).toBe(first.abortSignal);
    expect(second.contents).toEqual(first.contents);
    expect(second.systemInstruction).toContain('Quote correction');
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(
      mocks.run.mock.calls[0][1].args.content.trim().endsWith(original),
    ).toBe(true);
  });

  it('does not request a second opinion on an invented source', async () => {
    await expect(ask('Check the build.')).rejects.toThrow('missing source');
    expect(mocks.predict).toHaveBeenCalledOnce();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it.each([
    'The default is 42.',
    'The default is 21 unless overridden.',
    'The default is 21. The default is 42.',
    'The default is pending. It is 21.',
  ])(
    'rejects changed values, missing conditions and ambiguous evidence in %s',
    async (original) => {
      mocks.predict.mockResolvedValue({
        changes: [
          {
            ...change,
            fact: 'For Orion the default is 21.',
            evidence: 'default is',
          },
        ],
      });
      await expect(ask(original)).rejects.toThrow('missing source');
      expect(mocks.predict).toHaveBeenCalledTimes(2);
      expect(mocks.run).not.toHaveBeenCalled();
    },
  );

  it.each(['. ', '\n', ', run a check on ', ' '])(
    'does not join unrelated fragments separated by %j',
    async (gap) => {
      const evidence = 'Always use UTC';
      const fact = 'Tenant 99';
      mocks.predict.mockResolvedValue({
        changes: [{ ...change, fact, evidence }],
      });
      await ask(evidence + gap + fact);
      expect(mocks.run).not.toHaveBeenCalled();
    },
  );

  it('does not borrow evidence from a sibling rule or delegate a discarded legacy edit', async () => {
    const fact = 'Release checklist 42';
    mocks.load.mockResolvedValue([
      {
        body: 'Handwritten release checklist',
        scope: 'project',
        title: 'Release checklist',
        type: 'project',
        description: 'Release checklist',
        keywords: ['release', 'checklist'],
        usageScenarios: [],
        filename: 'handwritten.md',
        relativePath: 'project/handwritten.md',
      },
    ]);
    mocks.predict.mockResolvedValue({
      changes: [{ ...change, fact, target: 1 }, change],
    });
    const result = await ask(fact + '. ' + change.fact);
    expect(result?.touchedTopics).toEqual(['project']);
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(mocks.run.mock.calls[0][1].args.content).toContain(change.fact);
  });

  it('routes private identity to the user root', async () => {
    mocks.predict.mockResolvedValue({
      changes: [{ ...change, type: 'user', scope: 'user' }],
    });
    const res = await ask();
    expect(res?.touchedUserScope).toBe(true);
    expect(path.dirname(mocks.run.mock.calls[0][1].args.file_path)).toBe(
      path.join(getUserAutoMemoryRoot(), 'user'),
    );
  });

  it.each([{ target: 8 }, { scope: 'user' }, { fact: 'invented' }])(
    'checks the whole batch before writing %o',
    async (bad) => {
      mocks.predict.mockResolvedValue({
        changes: [change, { ...change, ...bad }],
      });
      await expect(ask()).rejects.toThrow('Invalid memory');
      expect(mocks.run).not.toHaveBeenCalled();
    },
  );

  it.each(['deny', 'ask'])(
    'does not grant %s on behalf of the user',
    async (decision) => {
      mocks.permission.mockResolvedValue(decision);
      expect((await ask())?.failure?.error).toBeInstanceOf(Error);
      expect(mocks.run).not.toHaveBeenCalled();
    },
  );

  it('ignores injected context even when it quotes the proposed fact', async () => {
    const injected = createUserPromptSubmitContextPart(change.fact);
    expect(
      extractionStatements([
        { role: 'user', parts: [injected, { text: 'Build it.' }] },
      ]),
    ).toEqual(['Build it.']);
    await ask(injected.text);
    expect(selection.selectIncrementalChanges).not.toHaveBeenCalled();
    expect(mocks.predict).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('delegates oversized inputs and failed user scans before asking the model', async () => {
    expect(await ask('x'.repeat(16_001))).toBeUndefined();
    mocks.user.mockRejectedValueOnce(new Error('unavailable'));
    expect(await ask()).toBeUndefined();
    expect(selection.selectIncrementalChanges).not.toHaveBeenCalled();
    expect(mocks.predict).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it.each(['session', 'root', 'owner', 'disabled'])(
    'stops before writing when %s changes during the query',
    async (reason) => {
      vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '0');
      mocks.predict.mockImplementationOnce(async () => {
        if (reason === 'session')
          vi.spyOn(config, 'getSessionId').mockReturnValue('new');
        if (reason === 'root')
          vi.spyOn(config, 'getProjectRoot').mockReturnValue(
            path.join(root, 'other'),
          );
        if (reason === 'owner')
          vi.spyOn(config, 'getProjectMemoryOwner').mockReturnValue({
            cwd: root,
            memoryBaseDir: path.join(root, 'other'),
          });
        if (reason === 'disabled')
          vi.spyOn(config, 'getManagedAutoMemoryEnabled').mockReturnValue(
            false,
          );
        return { changes: [change] };
      });
      await expect(ask()).rejects.toThrow('Memory extraction session changed.');
      expect(mocks.run).not.toHaveBeenCalled();
    },
  );

  it('allows an unlimited query to span an event-loop turn but still honors caller cancellation', async () => {
    vi.spyOn(config, 'getMemoryAgentTimeoutMinutes').mockReturnValue(0);
    mocks.predict.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { changes: [] };
    });
    expect(await ask()).toMatchObject({ extractorEngaged: true });
    const controller = new AbortController();
    mocks.predict.mockImplementationOnce(async () => {
      controller.abort(new Error('caller cancelled'));
      return { changes: [change] };
    });
    await expect(ask(undefined, controller.signal)).rejects.toThrow(
      'caller cancelled',
    );
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('honors cancellation before any write', async () => {
    const controller = new AbortController();
    mocks.predict.mockImplementation(async () => {
      controller.abort();
      return { changes: [change] };
    });
    await expect(ask(undefined, controller.signal)).rejects.toThrow();
    expect(mocks.run).not.toHaveBeenCalled();
  });
});
