/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { runAutoMemoryExtractionByAgent } from './extractionAgentPlanner.js';
import { scanAutoMemoryTopicDocuments } from './structured-scan.js';
import {
  AUTO_MEMORY_PINNED_DIRNAME,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from './paths.js';
import { runForkedAgent, getCacheSafeParams } from '../agents/forkedAgent.js';
import { slimCompactionInput } from '../services/compactionInputSlimming.js';
import { ToolNames } from '../tools/tool-names.js';
import { formatDateForContext } from '../core/environmentContext.js';
import { wrapAsyncHookContext } from '../hooks/async-hook-context.js';
import { AUTO_MEMORY_TREE_CATEGORIES } from './types.js';

vi.mock('./structured-scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./structured-scan.js')>();
  return {
    ...actual,
    scanAutoMemoryTopicDocuments: vi.fn(),
    // Explicit mock so the production scan does not silently fall through
    // to the real filesystem (it would only "work" because /tmp/user-memory
    // doesn't exist and listMarkdownFiles swallows ENOENT). Each test that
    // cares about user docs sets a mockReturnValue.
    scanUserAutoMemoryTopicDocuments: vi.fn().mockResolvedValue([]),
  };
});

vi.mock('./paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./paths.js')>();
  return {
    ...actual,
    getAutoMemoryRoot: vi.fn().mockReturnValue('/tmp/auto-memory'),
    getUserAutoMemoryRoot: vi.fn().mockReturnValue('/tmp/user-memory'),
  };
});

vi.mock('../agents/forkedAgent.js', () => ({
  runForkedAgent: vi.fn(),
  getCacheSafeParams: vi.fn(),
}));

describe('runAutoMemoryExtractionByAgent', () => {
  const mockConfig = {
    getSessionId: vi.fn().mockReturnValue('session-1'),
    getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
    getApprovalMode: vi.fn(),
    getMemoryAgentTimeoutMinutes: vi.fn().mockReturnValue(undefined),
    getMemoryAgentMaxTurns: vi.fn().mockReturnValue(undefined),
    getAutoMemoryPrompt: vi.fn().mockReturnValue('session routing contract'),
    getEffectiveInputModalities: vi.fn().mockReturnValue({}),
  } as unknown as Config;

  // Runs extraction after a completed forked run that touched `files`; the run
  // also reports them as `filesWritten` unless `written` is false.
  function extract(files: string[], { written = true } = {}) {
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      finalText: '',
      filesTouched: files,
      ...(written ? { filesWritten: files } : { filesRead: files }),
    });
    return runAutoMemoryExtractionByAgent(mockConfig, '/tmp');
  }

  const forkedCall = () => vi.mocked(runForkedAgent).mock.calls[0]?.[0];

  function expectScopes(
    result: Awaited<ReturnType<typeof runAutoMemoryExtractionByAgent>>,
    topics: string[],
    scopes: { project: boolean; user: boolean },
  ) {
    expect(result.touchedTopics).toEqual(expect.arrayContaining(topics));
    expect(result.touchedProjectScope).toBe(scopes.project);
    expect(result.touchedUserScope).toBe(scopes.user);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'I prefer terse responses.' }] },
        { role: 'model', parts: [{ text: 'Understood.' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(scanAutoMemoryTopicDocuments).mockResolvedValue([
      {
        scope: 'project',
        type: 'user',
        filePath: '/tmp/auto-memory/user/prefs.md',
        relativePath: 'user/prefs.md',
        filename: 'prefs.md',
        title: 'User Memory',
        description: 'User preferences',
        category: 'uncategorized',
        keywords: [],
        usageScenarios: [],
        body: '- Existing terse preference.',
        mtimeMs: 1,
      },
    ]);
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      finalText: '',
      filesTouched: [],
      filesWritten: [],
    });
  });

  it('derives touchedTopics from write receipts and returns systemMessage', async () => {
    const result = await extract(['/tmp/auto-memory/user/prefs.md']);

    expect(result).toEqual({
      touchedTopics: ['user'],
      touchedProjectScope: true,
      touchedUserScope: false,
      hasToolActivity: true,
      extractorEngaged: true,
      systemMessage: 'Managed auto-memory updated: user.md',
    });
    expect(getCacheSafeParams).toHaveBeenCalledWith('session-1');
    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        systemPrompt: expect.stringMatching(
          /category[\s\S]*usage_scenarios[\s\S]*discriminative retrieval terms or short phrases/,
        ),
        tools: ['read_file', 'grep_search', 'glob', 'write_file', 'edit'],
        maxTurns: 5,
        maxTimeMinutes: 2,
      }),
    );
    const systemPrompt =
      vi.mocked(runForkedAgent).mock.calls[0]?.[0].systemPrompt;
    for (const category of AUTO_MEMORY_TREE_CATEGORIES) {
      expect(systemPrompt).toContain(category);
    }
    expect(systemPrompt).toContain('at most 64 characters');
    expect(systemPrompt).toContain(
      'When editing an existing memory file, preserve its existing emphasis delimiter style',
    );
    expect(systemPrompt).toContain(
      'For new files, follow the format reference and keep emphasis style consistent within each file.',
    );
    expect(systemPrompt).toContain('Keep a blank line before and after lists.');
  });

  it('instructs the extractor to preserve user-authored conditions', async () => {
    await extract([]);

    const systemPrompt = forkedCall()?.systemPrompt;
    expect(systemPrompt).toContain(
      "Keep the user's original scope, ordering, prerequisites, exceptions, and level of obligation",
    );
    expect(systemPrompt).toContain(
      'Leave unsupported conditions and fallbacks out of every saved field',
    );
    expect(systemPrompt).toContain('copy the rule and its qualifiers verbatim');
    expect(systemPrompt).toContain(
      'Ordering by itself leaves outcomes unspecified',
    );
    expect(systemPrompt).toContain(
      'Keep a rule and all the conditions and exceptions that govern it in the same file',
    );
  });

  it('strips reminders, async hook output and reasoning from inherited history', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        {
          role: 'user',
          parts: [
            { text: wrapAsyncHookContext('background output') },
            {
              text: '<system-reminder>skill catalog</system-reminder>\n\nRemember that I prefer concise replies.',
            },
          ],
        },
        {
          role: 'model',
          parts: [
            { thought: true, text: 'hidden reasoning' },
            { functionCall: { name: 'read_file', args: { path: '/tmp/a' } } },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'read_file',
                response: { output: 'large tool result' },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'Understood.' }] },
        {
          role: 'user',
          parts: [{ text: wrapAsyncHookContext('late output') }],
        },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    expect(vi.mocked(runForkedAgent).mock.calls[0]?.[0].extraHistory).toEqual([
      {
        role: 'user',
        parts: [{ text: 'Remember that I prefer concise replies.' }],
      },
      {
        role: 'model',
        parts: [
          { functionCall: { name: 'read_file', args: { path: '/tmp/a' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'read_file',
              response: { output: 'large tool result' },
            },
          },
        ],
      },
      { role: 'model', parts: [{ text: 'Understood.' }] },
    ]);
  });

  it('drops a reminder-only message instead of inheriting it with empty parts', async () => {
    // A reminder-only `Content` is the common structural shape — the startup
    // skill-catalog prelude and mid-history MCP added-tool announcements are
    // emitted as their own part — and dropping those whole messages is where
    // this PR's token saving comes from. `parts.length > 0 ? … : []` is the
    // branch doing it: keeping the message would hand the forked agent a
    // `Content` with `parts: []` and put the reminder tokens right back.
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        {
          role: 'user',
          parts: [
            {
              text: '<system-reminder>\n<available_skills>\n<skill>\n<name>pdf</name>\n<description>Work with PDF files.</description>\n</skill>\n</available_skills>\n</system-reminder>',
            },
          ],
        },
        { role: 'user', parts: [{ text: 'Remember that I prefer tabs.' }] },
        {
          role: 'model',
          parts: [
            { text: '<system-reminder>Context refreshed.</system-reminder>' },
          ],
        },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    // Both reminder-only messages are gone entirely — no empty-`parts` entry
    // survives — the real turn is kept, and the resulting `user` tail is closed
    // with a model ack so `extraHistory` stays non-empty and alternates.
    expect(vi.mocked(runForkedAgent).mock.calls[0]?.[0].extraHistory).toEqual([
      { role: 'user', parts: [{ text: 'Remember that I prefer tabs.' }] },
      { role: 'model', parts: [{ text: 'Acknowledged.' }] },
    ]);
  });

  it('inherits no history when every message sanitizes away', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        {
          role: 'user',
          parts: [{ text: '<system-reminder>skill catalog</system-reminder>' }],
        },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    // The `sanitized.length === 0` guard returns `[]` instead of falling
    // through to the tail handling, which would read `sanitized[-1]`. An empty
    // `extraHistory` makes forkedAgent skip `initialMessages`, so the child
    // rebuilds its own env prelude — deliberate, and now pinned.
    expect(vi.mocked(runForkedAgent).mock.calls[0]?.[0].extraHistory).toEqual(
      [],
    );
  });

  it('preserves user turns containing unclosed system-reminder tags (#12961)', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        {
          role: 'user',
          parts: [
            {
              text: 'How does <system-reminder> work? Remember that I prefer Python.',
            },
          ],
        },
        { role: 'model', parts: [{ text: 'Understood.' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    expect(vi.mocked(runForkedAgent).mock.calls[0]?.[0].extraHistory).toEqual([
      {
        role: 'user',
        parts: [
          {
            text: 'How does <system-reminder> work? Remember that I prefer Python.',
          },
        ],
      },
      { role: 'model', parts: [{ text: 'Understood.' }] },
    ]);
  });

  it('keeps the triggering turn when sanitization empties the trailing model message', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'Remember I prefer tabs.' }] },
        { role: 'model', parts: [{ thought: true, text: 'reasoning' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    // The thought-only model message sanitizes away, leaving a `user` tail.
    // Dropping it would hand the extractor an empty history (forkedAgent
    // turns `[]` into `initialMessages: undefined`), so the turn that
    // triggered extraction is kept and closed with a model ack instead.
    expect(vi.mocked(runForkedAgent).mock.calls[0]?.[0].extraHistory).toEqual([
      { role: 'user', parts: [{ text: 'Remember I prefer tabs.' }] },
      { role: 'model', parts: [{ text: 'Acknowledged.' }] },
    ]);
  });

  it('never leaves an unanswered functionCall at the tail of the inherited history', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'read_file',
                args: { path: '/tmp/a' },
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: { output: 'real tool result' },
              },
            },
          ],
        },
        { role: 'model', parts: [{ thought: true, text: 'reasoning' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    // A one-shot trailing trim would delete the real `functionResponse` and
    // leave `functionCall` open at the tail, which the client then closes by
    // synthesizing an *error* response — telling the extractor its parent's
    // successful call failed.
    expect(vi.mocked(runForkedAgent).mock.calls[0]?.[0].extraHistory).toEqual([
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-1',
              name: 'read_file',
              args: { path: '/tmp/a' },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-1',
              name: 'read_file',
              response: { output: 'real tool result' },
            },
          },
        ],
      },
      { role: 'model', parts: [{ text: 'Acknowledged.' }] },
    ]);
  });

  it("states today's date in the task prompt", async () => {
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      finalText: '',
      filesTouched: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    // The inherited history is scrubbed of `<system-reminder>` blocks, and
    // those are the only carrier of the date; passing extraHistory also
    // suppresses the fork's env bootstrap. Without this line the prompt's
    // "convert relative dates to absolute dates" rule is unanswerable.
    const call = vi.mocked(runForkedAgent).mock.calls[0]?.[0];
    expect(call?.taskPrompt).toContain(`Today's date is`);
    expect(call?.taskPrompt).toContain(formatDateForContext());
  });

  it('does not inherit the session auto-memory routing contract', async () => {
    // The session contract routes body access through search_memory /
    // manage_memory — tools this agent does not have — and forbids the
    // direct file tools it does have. The extraction prompt already embeds
    // the frontmatter reference, so blanking the inherited section loses
    // nothing.
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      finalText: '',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    const call = vi.mocked(runForkedAgent).mock.calls[0]?.[0];
    expect(call?.config.getAutoMemoryPrompt()).toBe('');
    expect(call?.systemPrompt).toContain('Memory file format reference:');
  });

  it.each([
    [
      'threads the configured memory agent timeout into the forked agent',
      'getMemoryAgentTimeoutMinutes',
      'maxTimeMinutes',
      30,
    ],
    [
      'passes 0 through to disable the time limit',
      'getMemoryAgentTimeoutMinutes',
      'maxTimeMinutes',
      0,
    ],
    [
      'threads the configured memory agent turn limit into the forked agent',
      'getMemoryAgentMaxTurns',
      'maxTurns',
      25,
    ],
    [
      'passes the zero turn-limit sentinel through to the forked agent',
      'getMemoryAgentMaxTurns',
      'maxTurns',
      0,
    ],
  ] as const)('%s', async (_title, getter, param, value) => {
    vi.mocked(mockConfig[getter]).mockReturnValueOnce(value);

    await extract([]);

    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({ [param]: value }),
    );
  });

  it('returns empty touchedTopics when agent touches no files', async () => {
    const result = await extract([]);
    expect(result).toEqual({
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: false,
      extractorEngaged: false,
      systemMessage: undefined,
    });
  });

  it.each([
    { filesRead: [], engaged: false },
    { filesRead: ['/tmp/outside.md'], engaged: false },
    { filesRead: ['/tmp/auto-memory/user/prefs.md'], engaged: true },
    { filesRead: ['/tmp/user-memory/user/role.md'], engaged: true },
  ])(
    'counts only successful memory-scoped reads as engagement without marking write scopes: %j',
    async ({ filesRead, engaged }) => {
      vi.mocked(runForkedAgent).mockResolvedValue({
        status: 'completed',
        filesTouched: ['/tmp/auto-memory/user/missing.md'],
        filesRead,
        filesWritten: [],
      });
      const result = await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');
      expect(result.hasToolActivity).toBe(true);
      expect(result.extractorEngaged).toBe(engaged);
      expect(result.touchedTopics).toEqual([]);
      expect(result.touchedProjectScope).toBe(false);
      expect(result.touchedUserScope).toBe(false);
    },
  );

  it('forwards abortSignal to runForkedAgent', async () => {
    const controller = new AbortController();
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesRead: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(
      mockConfig,
      '/tmp',
      [],
      controller.signal,
    );

    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({ abortSignal: controller.signal }),
    );
  });

  it('rejects before invoking runForkedAgent when abortSignal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('flush deadline expired'));

    await expect(
      runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [], controller.signal),
    ).rejects.toThrow('flush deadline expired');

    expect(runForkedAgent).not.toHaveBeenCalled();
  });

  it('preserves skipped history when the live captured tail no longer contains it', async () => {
    const skipped = {
      role: 'user',
      parts: [{ text: 'Remember that I prefer reviews in Chinese.' }],
    };
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [skipped]);
    expect(forkedCall()?.extraHistory?.[0]).toEqual(skipped);
    expect(forkedCall()?.extraHistory).toContainEqual({
      role: 'user',
      parts: [{ text: 'I prefer terse responses.' }],
    });
  });

  it('forwards only the skipped entries the captured tail no longer holds', async () => {
    // The parked slice and the captured tail are separate copies of the same
    // live history, so their shared entries are equal by value, not identity.
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'turn 2' }] },
        { role: 'model', parts: [{ text: 'reply 2' }] },
        { role: 'user', parts: [{ text: 'turn 3' }] },
        { role: 'model', parts: [{ text: 'reply 3' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      { role: 'user', parts: [{ text: 'turn 1' }] },
      { role: 'model', parts: [{ text: 'reply 1' }] },
      { role: 'user', parts: [{ text: 'turn 2' }] },
      { role: 'model', parts: [{ text: 'reply 2' }] },
    ]);
    const texts = (forkedCall()?.extraHistory ?? []).flatMap((entry) =>
      (entry.parts ?? []).map((part) => part.text),
    );
    expect(texts).toEqual([
      'turn 1',
      'reply 1',
      'turn 2',
      'reply 2',
      'turn 3',
      'reply 3',
    ]);
  });

  it('inherits only the last 40 entries of a longer captured history', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: Array.from({ length: 50 }, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'model',
        parts: [{ text: `entry ${index}` }],
      })),
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');
    const texts = (forkedCall()?.extraHistory ?? []).flatMap((entry) =>
      (entry.parts ?? []).map((part) => part.text),
    );
    expect(texts).toEqual(
      Array.from({ length: 40 }, (_, index) => `entry ${index + 10}`),
    );
  });

  it('drops a parked slice the captured tail covers from before it', async () => {
    // The close-flush shape: the tail is the whole short history, so it starts
    // before the parked slice instead of inside it. Whole-slice contiguity is
    // the only proof that the slice is covered, and it must drop it entirely.
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'turn 0' }] },
        { role: 'model', parts: [{ text: 'reply 0' }] },
        { role: 'user', parts: [{ text: 'turn 1' }] },
        { role: 'model', parts: [{ text: 'reply 1' }] },
        { role: 'user', parts: [{ text: 'turn 2' }] },
        { role: 'model', parts: [{ text: 'reply 2' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      { role: 'user', parts: [{ text: 'turn 2' }] },
      { role: 'model', parts: [{ text: 'reply 2' }] },
    ]);
    const texts = (forkedCall()?.extraHistory ?? []).flatMap((entry) =>
      (entry.parts ?? []).map((part) => part.text),
    );
    expect(texts.filter((text) => text === 'turn 2')).toHaveLength(1);
    expect(texts).toEqual([
      'turn 0',
      'reply 0',
      'turn 1',
      'reply 1',
      'turn 2',
      'reply 2',
    ]);
  });

  it('does not treat an assistant echo of a user turn as covering that user turn', async () => {
    const parkedUser = { role: 'user', parts: [{ text: 'ship it' }] };
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'model', parts: [{ text: 'ship it' }] },
        { role: 'user', parts: [{ text: 'next' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [parkedUser]);
    expect(forkedCall()?.extraHistory?.[0]).toEqual(parkedUser);
  });

  it('drops a parked slice whose captured copy was slimmed and curated', async () => {
    // The tail is the curated, slimmed rendering of raw history: media became
    // placeholder text and adjacent user entries merged. The slice is still
    // covered, so it must neither come first again nor re-ship the media.
    const image = { inlineData: { mimeType: 'image/png', data: 'AAAA' } };
    const [placeholder] = slimCompactionInput([
      { role: 'user', parts: [image] },
    ]).slimmedHistory[0].parts!;
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'turn 0' }] },
        { role: 'model', parts: [{ text: 'reply 0' }] },
        {
          role: 'user',
          parts: [{ text: 'Remember: target release/2.6.' }, placeholder],
        },
        { role: 'model', parts: [{ text: 'reply 1' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      { role: 'user', parts: [{ text: 'Remember: target release/2.6.' }] },
      { role: 'user', parts: [image] },
      { role: 'model', parts: [{ text: 'reply 1' }] },
    ]);
    const history = forkedCall()?.extraHistory ?? [];
    expect(history[0]?.parts?.[0]?.text).toBe('turn 0');
    expect(
      history.flatMap((entry) => entry.parts ?? []).some((p) => p.inlineData),
    ).toBe(false);
    expect(
      history
        .flatMap((entry) => (entry.parts ?? []).map((part) => part.text))
        .filter((text) => text === 'reply 1'),
    ).toHaveLength(1);
  });

  it('ships a supported image once when the captured tail kept it', async () => {
    const image = { inlineData: { mimeType: 'image/png', data: 'AAAA' } };
    vi.mocked(mockConfig.getEffectiveInputModalities).mockReturnValueOnce({
      image: true,
    });
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'turn 0' }] },
        { role: 'model', parts: [{ text: 'reply 0' }] },
        { role: 'user', parts: [image] },
        { role: 'model', parts: [{ text: 'reply 1' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      { role: 'user', parts: [image] },
      { role: 'model', parts: [{ text: 'reply 1' }] },
    ]);
    const parts = (forkedCall()?.extraHistory ?? []).flatMap(
      (entry) => entry.parts ?? [],
    );
    expect(parts.filter((part) => part.inlineData)).toHaveLength(1);
  });

  it('forwards parked turns when the tail only shares their first entry', async () => {
    // The tail begins after the slice, and only the slice's first entry
    // happens to equal the tail's first one. A single equal entry is not
    // proof of coverage: dropping the rest would lose the skipped turn.
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'model', parts: [{ text: 'reply 2' }] },
        { role: 'user', parts: [{ text: 'turn 3' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      { role: 'model', parts: [{ text: 'reply 2' }] },
      { role: 'user', parts: [{ text: 'turn 2' }] },
    ]);
    const texts = (forkedCall()?.extraHistory ?? []).flatMap((entry) =>
      (entry.parts ?? []).map((part) => part.text),
    );
    expect(texts).toContain('turn 2');
  });

  it('requires the whole trailing overlap to match before trimming a parked slice', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        { role: 'user', parts: [{ text: 'yes' }] },
        { role: 'model', parts: [{ text: 'Something else' }] },
        { role: 'user', parts: [{ text: 'next' }] },
        { role: 'model', parts: [{ text: 'reply' }] },
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      { role: 'user', parts: [{ text: 'yes' }] },
      { role: 'model', parts: [{ text: 'ok' }] },
      { role: 'user', parts: [{ text: 'yes' }] },
      { role: 'model', parts: [{ text: 'Done — here is the checklist.' }] },
    ]);
    const texts = (forkedCall()?.extraHistory ?? []).flatMap((entry) =>
      (entry.parts ?? []).map((part) => part.text),
    );
    expect(texts).toContain('ok');
    expect(texts).toContain('Done — here is the checklist.');
  });

  it('does not treat two tool calls with the same name as the same turn', async () => {
    // Two `read_file` calls on different paths compare equal by name alone,
    // which would drop the parked instruction behind the unrelated call.
    const parkedCall = {
      role: 'model',
      parts: [
        { functionCall: { name: 'read_file', args: { path: '/repo/a.ts' } } },
      ],
    };
    const sharedUser = {
      role: 'user',
      parts: [{ text: 'Remember: every release PR targets release/2.6.' }],
    };
    vi.mocked(getCacheSafeParams).mockReturnValue({
      generationConfig: {},
      history: [
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'read_file',
                args: { path: '/repo/OTHER.ts' },
              },
            },
          ],
        },
        sharedUser,
      ],
      model: 'qwen3-coder-plus',
      version: 1,
    });
    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp', [
      parkedCall,
      sharedUser,
    ]);
    expect(forkedCall()?.extraHistory?.[0]).toEqual(parkedCall);
  });

  it('uses a scoped config that denies shell and outside writes', async () => {
    await extract([], { written: false });

    const permissionManager = forkedCall()?.config.getPermissionManager?.();
    expect(permissionManager).toBeDefined();
    expect(await permissionManager!.isToolEnabled(ToolNames.SHELL)).toBe(false);
    expect(
      permissionManager!.findMatchingDenyRule({
        toolName: ToolNames.WRITE_FILE,
        filePath: '/tmp/outside.md',
      }),
    ).toBe(
      'ManagedAutoMemory(write_file: only within /tmp/user-memory or /tmp/auto-memory)',
    );
    expect(
      await permissionManager!.evaluate({
        toolName: ToolNames.WRITE_FILE,
        filePath: '/tmp/outside.md',
      }),
    ).toBe('deny');
  });

  it('confines the extraction agent reads to the managed memory roots', async () => {
    // The inherited history is untrusted free text, and this agent runs under
    // YOLO, so the task prompt's "do not inspect unrelated files" cannot be the
    // only thing standing between a prompt-injected instruction and
    // read_file/grep_search over the whole filesystem. Both sibling memory
    // agents pass restrictReadsToMemoryPaths for the same read-only-memory job.
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      finalText: '',
      filesTouched: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    const call = vi.mocked(runForkedAgent).mock.calls[0]?.[0];
    const permissionManager = call?.config.getPermissionManager?.();
    expect(permissionManager).toBeDefined();
    expect(
      permissionManager!.findMatchingDenyRule({
        toolName: ToolNames.READ_FILE,
        filePath: '/home/dev/.ssh/id_rsa',
      }),
    ).toBe(
      'ManagedAutoMemory(read_file: only within /tmp/user-memory or /tmp/auto-memory)',
    );
    await expect(
      permissionManager!.evaluate({
        toolName: ToolNames.READ_FILE,
        filePath: '/home/dev/.ssh/id_rsa',
      }),
    ).resolves.toBe('deny');
    await expect(
      permissionManager!.evaluate({
        toolName: ToolNames.GREP,
        filePath: '/home/dev/.ssh',
      }),
    ).resolves.toBe('deny');
    // Reads inside either managed root stay allowed — that is the agent's job,
    // including the docs past the prompt's summary cap.
    await expect(
      permissionManager!.evaluate({
        toolName: ToolNames.READ_FILE,
        filePath: '/tmp/auto-memory/user/prefs.md',
      }),
    ).resolves.toBe('allow');
    await expect(
      permissionManager!.evaluate({
        toolName: ToolNames.READ_FILE,
        filePath: '/tmp/user-memory/feedback/terse.md',
      }),
    ).resolves.toBe('allow');
  });

  it('protects pinned memory in both managed-memory scopes', async () => {
    await extract([], { written: false });

    const permissionManager = forkedCall()?.config.getPermissionManager?.();
    expect(permissionManager).toBeDefined();
    const pinned = AUTO_MEMORY_PINNED_DIRNAME;
    const { WRITE_FILE, EDIT } = ToolNames;
    for (const [toolName, filePath, decision] of [
      [WRITE_FILE, `/tmp/auto-memory/${pinned}/architecture.md`, 'deny'],
      [EDIT, `/tmp/auto-memory/${pinned}/architecture.md`, 'deny'],
      [WRITE_FILE, `/tmp/user-memory/${pinned}/preferences.md`, 'deny'],
      [EDIT, `/tmp/user-memory/${pinned}/preferences.md`, 'deny'],
      [WRITE_FILE, '/tmp/auto-memory/project/ordinary.md', 'allow'],
      [EDIT, '/tmp/user-memory/user/ordinary.md', 'allow'],
      [WRITE_FILE, `/tmp/auto-memory/project/${pinned}/notes.md`, 'allow'],
      [EDIT, `/tmp/auto-memory/${pinned}-notes/notes.md`, 'allow'],
    ] as const) {
      await expect(
        permissionManager!.evaluate({ toolName, filePath }),
      ).resolves.toBe(decision);
    }
  });

  it('instructs the extraction agent to preserve pinned memory', async () => {
    await extract([], { written: false });

    const call = forkedCall();
    expect(call?.taskPrompt).toContain(
      `top-level \`${AUTO_MEMORY_PINNED_DIRNAME}/\` directory`,
    );
    expect(call?.taskPrompt).toContain(
      'You may read them to avoid duplicates, but never modify, overwrite, rename, merge into, or delete',
    );
    expect(call?.taskPrompt).toContain(
      'Prefer updating an existing writable memory file',
    );
    expect(call?.taskPrompt).toContain(
      'The runtime regenerates `MEMORY.md` after your writes.',
    );
  });

  it('instructs the extraction agent to avoid dated run logs, update topics in place, and keep workspace operational facts in project memory', async () => {
    await extract([], { written: false });

    const call = forkedCall();
    expect(call?.systemPrompt).toContain('One-off execution or run outcomes');
    expect(call?.systemPrompt).toContain(
      'never save workspace-bound facts in user memory.',
    );
    expect(call?.taskPrompt).toContain(
      'Prefer updating an existing writable memory file in place over creating a duplicate or a dated/versioned sibling file',
    );
  });

  it('passes index protection only for the extraction agent', async () => {
    await extract([]);
    const permissionManager = forkedCall()?.config.getPermissionManager?.();
    await expect(
      permissionManager!.evaluate({
        toolName: ToolNames.WRITE_FILE,
        filePath: '/tmp/user-memory/MEMORY.md',
      }),
    ).resolves.toBe('deny');
  });

  it('does not advertise unregistered tools to the extraction agent', async () => {
    await extract([], { written: false });

    const call = forkedCall();
    expect(call?.taskPrompt).toContain('Available tools in this run');
    // list_directory is disabled by default, so the prompt must not steer this
    // turn-budgeted background agent toward an unregistered tool.
    expect(call?.taskPrompt).not.toContain('list_directory');
    // Same for shell: it is no longer in this agent's `tools` list and the
    // scoped config denies it, so advertising it would burn one of the 5
    // turns on a call that cannot execute. The sibling dream agent does keep
    // shell (dreamAgentPlanner passes allowShell), so this stays per-agent.
    expect(call?.taskPrompt).not.toContain('run_shell_command');
  });

  it('throws when getCacheSafeParams returns null', async () => {
    vi.mocked(getCacheSafeParams).mockReturnValue(null);
    await expect(
      runAutoMemoryExtractionByAgent(mockConfig, '/tmp'),
    ).rejects.toThrow('no cache-safe params');
  });

  it.each([
    {
      status: 'failed' as const,
      terminateReason: 'MAX_TURNS',
      message: 'Agent stopped: maximum turns reached.',
    },
    {
      status: 'cancelled' as const,
      terminateReason: 'CANCELLED',
      message: 'Extraction agent did not complete successfully',
    },
  ])(
    'returns successful body writes when the fork is $status',
    async ({ status, terminateReason, message }) => {
      vi.mocked(runForkedAgent).mockResolvedValue({
        status,
        terminateReason,
        filesTouched: [
          '/tmp/auto-memory/project/arch.md',
          '/tmp/user-memory/feedback/prefs.md',
        ],
        filesWritten: ['/tmp/auto-memory/project/arch.md'],
      });

      const result = await runAutoMemoryExtractionByAgent(
        mockConfig,
        '/tmp/project',
      );
      expectScopes(result, ['project'], { project: true, user: false });
      expect(result.failure?.error).toEqual(new Error(message));
    },
  );

  it.each([false, true])(
    'counts an index-only run as progress only with a successful read (%s)',
    async (readIndex) => {
      const index = '/tmp/auto-memory/MEMORY.md';
      vi.mocked(runForkedAgent).mockResolvedValue({
        status: 'completed',
        filesTouched: [index],
        filesRead: readIndex ? [index] : [],
        filesWritten: [],
      });

      const result = await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');
      expect(result.hasToolActivity).toBe(readIndex);
      expect(result.touchedTopics).toEqual([]);
    },
  );

  it('requests full reconciliation if the fork rejects without receipts', async () => {
    const error = new Error('model stream interrupted');
    vi.mocked(runForkedAgent).mockRejectedValue(error);

    const result = await runAutoMemoryExtractionByAgent(
      mockConfig,
      '/tmp/project',
    );
    expect(result.failure).toEqual({ error, reconcileAll: true });
  });

  it('ignores non-memory file paths in filesTouched', async () => {
    const result = await extract([
      '/tmp/auto-memory/project/arch.md',
      '/tmp/auto-memory/reference/api.md',
      '/tmp/some/other/file.ts',
    ]);
    expectScopes(result, ['project', 'reference'], {
      project: true,
      user: false,
    });
    expect(result.touchedTopics).not.toContain('user');
  });

  it('attributes user-rooted writes to the user scope (not project)', async () => {
    const result = await extract([
      '/tmp/user-memory/user/role.md',
      '/tmp/user-memory/feedback/terse.md',
    ]);
    expectScopes(result, ['user', 'feedback'], { project: false, user: true });
  });

  it('classifies file paths when the root is backslash-native (Windows) but agent reports forward slashes', async () => {
    // Windows roots are backslash-separated (`C:\Users\foo\...\memory`) while
    // the agent's reported `filesTouched` commonly come back forward-slashed;
    // classification must still succeed, or user-scope writes silently fail
    // to rebuild the index on Windows.
    // Sticky mockReturnValue (not Once): production calls each helper twice
    // per extraction (prompt builder + touched-topics classifier). Restored
    // below to keep later tests on the suite's POSIX defaults.
    vi.mocked(getAutoMemoryRoot).mockReturnValue(
      'C:\\Users\\foo\\.qwen\\projects\\proj\\memory',
    );
    vi.mocked(getUserAutoMemoryRoot).mockReturnValue(
      'C:\\Users\\foo\\.qwen\\memories',
    );

    try {
      const result = await extract([
        'C:/Users/foo/.qwen/projects/proj/memory/project/release.md',
        'C:/Users/foo/.qwen/memories/user/role.md',
      ]);
      expectScopes(result, ['project', 'user'], { project: true, user: true });
    } finally {
      vi.mocked(getAutoMemoryRoot).mockReturnValue('/tmp/auto-memory');
      vi.mocked(getUserAutoMemoryRoot).mockReturnValue('/tmp/user-memory');
    }
  });

  it('classifies file paths regardless of which separator the agent reported', async () => {
    // Mocked roots are POSIX (`/tmp/...`); on Windows hosts the agent's
    // filesTouched may use either separator, and the check must accept both.
    const result = await extract([
      '/tmp/auto-memory\\project\\arch.md',
      '/tmp/user-memory\\user\\role.md',
    ]);
    expectScopes(result, ['project', 'user'], { project: true, user: true });
  });

  it('rejects sibling directories that share a root prefix (no startsWith collision)', async () => {
    // /tmp/auto-memory-other/ shares the mocked root's string prefix but is a
    // different directory; the trailing-separator guard must keep it out of
    // both scopes.
    const result = await extract(
      ['/tmp/auto-memory-other/user/x.md', '/tmp/user-memory-backup/user/y.md'],
      { written: false },
    );
    expect(result.touchedTopics).toEqual([]);
    expect(result.touchedProjectScope).toBe(false);
    expect(result.touchedUserScope).toBe(false);
  });

  it('reports both scopes when the agent writes to both roots in one run', async () => {
    const result = await extract([
      '/tmp/user-memory/user/role.md',
      '/tmp/auto-memory/project/release.md',
    ]);
    expectScopes(result, ['user', 'project'], { project: true, user: true });
  });

  it('includes the existing keyword vocabulary in the agent task prompt', async () => {
    // The reuse-canonical-terms instruction is meaningless unless the
    // vocabulary snapshot actually reaches the task prompt.
    vi.mocked(scanAutoMemoryTopicDocuments).mockResolvedValue([
      {
        scope: 'project',
        type: 'project',
        filePath: '/tmp/auto-memory/project/conventions.md',
        relativePath: 'project/conventions.md',
        filename: 'conventions.md',
        title: 'Project conventions',
        description: 'Project conventions memory',
        category: 'project_introduction',
        keywords: ['terse responses', 'memory migration'],
        usageScenarios: [],
        body: 'Prefer terse responses.',
        mtimeMs: 1,
      },
    ]);
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      finalText: '',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    const taskPrompt = vi.mocked(runForkedAgent).mock.calls[0]?.[0].taskPrompt;
    expect(taskPrompt).toContain('## Existing keyword vocabulary');
    expect(taskPrompt).toContain('terse responses');
  });

  it('bounds description length in the extraction system prompt and existing-memory summary', async () => {
    vi.mocked(scanAutoMemoryTopicDocuments).mockResolvedValue([
      {
        scope: 'project',
        type: 'feedback',
        filePath: '/tmp/auto-memory/feedback/bloated.md',
        relativePath: 'feedback/bloated.md',
        filename: 'bloated.md',
        title: `Title ${'T'.repeat(500)}TITLE_TAIL`,
        description: `Summary ${'D'.repeat(20_000)}DESC_TAIL`,
        category: 'common_pitfall',
        keywords: [],
        usageScenarios: [],
        body: 'Concise rule body.',
        mtimeMs: 1,
      },
    ]);
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runAutoMemoryExtractionByAgent(mockConfig, '/tmp');

    const call = forkedCall();
    expect(call?.systemPrompt).toContain(
      'Keep each memory description to a single concise line of at most 512 characters',
    );
    expect(call?.taskPrompt).not.toContain('DESC_TAIL');
    expect(call?.taskPrompt).not.toContain('TITLE_TAIL');
    const summaryLine = call?.taskPrompt
      .split('\n')
      .find((line) => line.includes('(feedback/bloated.md) — '));
    expect(summaryLine).toBeDefined();
    const renderedDesc = summaryLine!.split(') — ')[1] ?? '';
    expect(renderedDesc.length).toBe(512);
    expect(call?.taskPrompt.length).toBeLessThan(5_000);
  });
});
