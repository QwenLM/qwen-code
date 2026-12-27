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
    expect(await ask('Correction: ' + fact)).toBeUndefined();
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
    expect(mocks.predict).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('delegates oversized inputs and failed user scans before asking the model', async () => {
    expect(await ask('x'.repeat(16_001))).toBeUndefined();
    mocks.user.mockRejectedValueOnce(new Error('unavailable'));
    expect(await ask()).toBeUndefined();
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
