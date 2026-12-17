/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Startup prelude persistence and the MCP / skill reminder dedup a replayed
// or rebuilt prelude seeds. The Config is a proxy: any method a test does not
// configure returns undefined, which these paths treat as "not available".

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { SessionStartSource } from '../hooks/types.js';
import { MCPDiscoveryState } from '../tools/mcp-client.js';
import {
  collectAvailableSkillEntries,
  type AvailableSkillEntry,
} from '../tools/skill-utils.js';
import { ToolNames } from '../tools/tool-names.js';
import { userText } from '../test-utils/model-fixtures.js';
import { LlmClient } from './client.js';
import type { LlmChat } from './llm-chat.js';
import {
  buildAddedMcpToolsReminder,
  buildMcpServerInstructionsReminderFromEntries,
  getInitialChatHistory,
} from './environmentContext.js';

vi.mock('./environmentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./environmentContext.js')>()),
  getInitialChatHistory: vi.fn(),
}));
// Git status would shell out to git; these paths never read it.
vi.mock('../utils/git-status-cache.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/git-status-cache.js')>()),
  ClientGitStatusState: class {
    invalidate() {}
    getSync() {
      return null;
    }
    async getAsync() {
      return null;
    }
  },
}));
vi.mock('../tools/skill-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/skill-utils.js')>()),
  collectAvailableSkillEntries: vi.fn(),
}));

/** An object whose unlisted methods are lazily created `vi.fn()`s. */
function stubbed<T>(defined: Record<string, unknown>): T {
  return new Proxy(defined, {
    get: (target, name) => {
      if (typeof name === 'symbol' || name === 'then') return undefined;
      return (target[name] ??= vi.fn());
    },
  }) as T;
}

const resumedSession = (messages: unknown[]) =>
  ({
    conversation: {
      sessionId: 'resumed-session-id',
      projectHash: 'project-hash',
      startTime: new Date(0).toISOString(),
      lastUpdated: new Date(0).toISOString(),
      messages,
    },
    filePath: '/test/session.jsonl',
    lastCompletedUuid: null,
  }) as unknown as ReturnType<Config['getResumedSessionData']>;

const transcriptRecord = (uuid: string, type: string, fields: object) => ({
  uuid,
  parentUuid: null,
  sessionId: 'resumed-session-id',
  timestamp: new Date(0).toISOString(),
  type,
  cwd: '/test/project',
  version: '1.0.0',
  ...fields,
});

describe('LlmClient startup prelude', () => {
  let mockConfig: Config;
  let client: LlmClient;

  const initializedClient = async () => {
    const fresh = new LlmClient(mockConfig);
    await fresh.initialize();
    return fresh;
  };
  const restoreFromRuntime = (runtime: object) =>
    vi
      .mocked(mockConfig.getSessionRestoreRuntime)
      .mockReturnValue(
        runtime as unknown as ReturnType<Config['getSessionRestoreRuntime']>,
      );
  const installHistoryChat = (history: Content[]) => {
    const chat = {
      getHistory: vi.fn(() => structuredClone(history)),
      getHistoryShallow: vi.fn(() => history.map((c) => ({ ...c }))),
      setHistory: vi.fn(),
      getCompletedToolCallIds: vi.fn(),
    };
    client['chat'] = chat as unknown as LlmChat;
    return chat;
  };
  /** Refreshes over `history` with `prelude` rebuilt; returns setHistory. */
  const refreshOver = async (history: Content[], prelude: Content[]) => {
    const chat = installHistoryChat(history);
    vi.mocked(getInitialChatHistory).mockResolvedValueOnce([prelude, []]);
    await client.refreshStartupContextReminder();
    return chat.setHistory;
  };

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.mocked(getInitialChatHistory).mockImplementation(
      async (_config, extraHistory) => [
        [
          userText('<system-reminder>\nMocked env context\n</system-reminder>'),
          ...(extraHistory ?? []),
        ],
        [],
      ],
    );
    const toolRegistry = stubbed({
      getFunctionDeclarations: vi.fn().mockReturnValue([]),
      getDeferredToolSummary: vi.fn().mockReturnValue([]),
      getAllToolNames: vi.fn().mockReturnValue([]),
      getMcpServerInstructions: vi.fn().mockReturnValue(new Map()),
      getMcpClientManager: vi.fn().mockReturnValue({
        getDiscoveryState: () => MCPDiscoveryState.NOT_STARTED,
      }),
    });
    mockConfig = stubbed<Config>({
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getModel: vi.fn().mockReturnValue('test-model'),
      getContentGeneratorConfig: vi
        .fn()
        .mockReturnValue({ model: 'test-model' }),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      getMemoryManager: vi.fn().mockReturnValue(stubbed({})),
      consumeInlineAnnouncedSkillKeys: vi.fn().mockReturnValue(new Set()),
    });
    client = await initializedClient();
  });

  describe('resume', () => {
    it('reports no stored prelude to the history builder on resume', async () => {
      const recorder = { recordStartupContext: vi.fn() };
      vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(
        recorder as unknown as ReturnType<Config['getChatRecordingService']>,
      );
      const reminder = userText(
        '<system-reminder>\nlate MCP tools\n</system-reminder>',
      );
      const apiHistory = [reminder, userText('resumed')];
      restoreFromRuntime({
        apiHistory,
        hasStartupContext: false,
        uiTelemetryEvents: [],
      });

      await initializedClient();

      expect(getInitialChatHistory).toHaveBeenCalledWith(
        mockConfig,
        apiHistory,
        expect.objectContaining({ hasStartupContext: false }),
      );
      expect(recorder.recordStartupContext).toHaveBeenCalled();
    });
    it('reports no stored prelude for a reminder-first legacy transcript', async () => {
      const recorder = { recordStartupContext: vi.fn() };
      vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(
        recorder as unknown as ReturnType<Config['getChatRecordingService']>,
      );
      const reminder = userText(
        '<system-reminder>\nlate MCP tools\n</system-reminder>',
      );
      vi.mocked(mockConfig.getResumedSessionData).mockReturnValue(
        resumedSession([
          transcriptRecord('late', 'system', {
            subtype: 'context_reminder',
            message: reminder,
          }),
          transcriptRecord('u1', 'user', { message: userText('resumed') }),
        ]),
      );

      await initializedClient();

      const lastHistoryCall = vi
        .mocked(getInitialChatHistory)
        .mock.calls.at(-1);
      expect(lastHistoryCall?.[0]).toBe(mockConfig);
      expect(lastHistoryCall?.[1]).toHaveLength(2);
      expect(lastHistoryCall?.[1]?.[0]).toEqual(reminder);
      expect(lastHistoryCall?.[2]).toEqual(
        expect.objectContaining({ hasStartupContext: false }),
      );
      expect(recorder.recordStartupContext).toHaveBeenCalled();
    });
    it('reports a stored prelude for a legacy startup_context transcript', async () => {
      const recorder = { recordStartupContext: vi.fn() };
      vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(
        recorder as unknown as ReturnType<Config['getChatRecordingService']>,
      );
      const prelude = userText(
        '<system-reminder>\nstored startup context\n</system-reminder>',
      );
      vi.mocked(mockConfig.getResumedSessionData).mockReturnValue(
        resumedSession([
          transcriptRecord('startup', 'system', {
            subtype: 'startup_context',
            message: prelude,
          }),
          transcriptRecord('u1', 'user', { message: userText('resumed') }),
        ]),
      );

      await initializedClient();

      const lastHistoryCall = vi
        .mocked(getInitialChatHistory)
        .mock.calls.at(-1);
      expect(lastHistoryCall?.[0]).toBe(mockConfig);
      expect(lastHistoryCall?.[1]).toHaveLength(2);
      expect(lastHistoryCall?.[1]?.[0]).toEqual(prelude);
      expect(lastHistoryCall?.[2]).toEqual(
        expect.objectContaining({ hasStartupContext: true }),
      );
      expect(recorder.recordStartupContext).not.toHaveBeenCalled();
    });
  });

  describe('startChat', () => {
    it('records a generated startup prelude but not a replayed one', async () => {
      const recorder = { recordStartupContext: vi.fn() };
      vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(
        recorder as unknown as ReturnType<Config['getChatRecordingService']>,
      );
      const prelude = userText(
        '<system-reminder>\nstartup prelude\n</system-reminder>',
      );
      vi.mocked(getInitialChatHistory).mockResolvedValueOnce([[prelude], []]);

      await client.startChat();

      expect(recorder.recordStartupContext).toHaveBeenCalledWith(prelude);

      recorder.recordStartupContext.mockClear();
      const stored = userText(
        '<system-reminder>\nstored prelude\n</system-reminder>',
      );
      const resumed = [stored, userText('resumed')];
      vi.mocked(getInitialChatHistory).mockResolvedValueOnce([resumed, []]);

      await client.startChat(resumed, SessionStartSource.Resume);

      expect(recorder.recordStartupContext).not.toHaveBeenCalled();
    });
    it('rebuilds a prelude when resume reports none was stored', async () => {
      const recorder = { recordStartupContext: vi.fn() };
      vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(
        recorder as unknown as ReturnType<Config['getChatRecordingService']>,
      );
      const reminder = userText(
        '<system-reminder>\nlate MCP tools\n</system-reminder>',
      );
      const resumed = [reminder, userText('resumed')];
      const rebuilt = [
        userText('<system-reminder>\nrebuilt prelude\n</system-reminder>'),
        ...resumed,
      ];
      vi.mocked(getInitialChatHistory).mockResolvedValueOnce([rebuilt, []]);

      await client.startChat(
        resumed,
        SessionStartSource.Resume,
        undefined,
        false,
      );

      expect(getInitialChatHistory).toHaveBeenCalledWith(
        mockConfig,
        resumed,
        expect.objectContaining({ hasStartupContext: false }),
      );
      expect(recorder.recordStartupContext).toHaveBeenCalledWith(rebuilt[0]);
    });
    it('does not record an existing reminder when no prelude was generated', async () => {
      const recorder = { recordStartupContext: vi.fn() };
      vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(
        recorder as unknown as ReturnType<Config['getChatRecordingService']>,
      );
      const reminder = userText(
        '<system-reminder>\nlate MCP tools\n</system-reminder>',
      );
      const resumed = [reminder, userText('resumed')];
      vi.mocked(getInitialChatHistory).mockResolvedValueOnce([resumed, []]);

      await client.startChat(
        resumed,
        SessionStartSource.Resume,
        undefined,
        false,
      );

      expect(recorder.recordStartupContext).not.toHaveBeenCalled();
    });
    it('seeds skill dedup from a stored prelude listing', async () => {
      const stored: Content = {
        role: 'user',
        parts: [
          { text: '<system-reminder>\nstored prelude\n</system-reminder>' },
          {
            text: [
              '<system-reminder>',
              'The following skills are available for use with the Skill tool.',
              '<available_skills>',
              '<skill>',
              '<name>',
              'existing',
              '</name>',
              '<location>',
              'project',
              '</location>',
              '</skill>',
              '</available_skills>',
              '</system-reminder>',
            ].join('\n'),
          },
        ],
      };
      const resumed = [stored, userText('resumed')];
      vi.mocked(getInitialChatHistory).mockResolvedValueOnce([resumed, []]);

      await client.startChat(resumed, SessionStartSource.Resume);

      expect(
        (client as unknown as { announcedSkillReminderKeys: Set<string> })
          .announcedSkillReminderKeys,
      ).toEqual(new Set(['skill:existing']));
    });
    it('holds MCP reminder dedup from a stored prelude until discovery', async () => {
      const stored: Content = {
        role: 'user',
        parts: [
          { text: '<system-reminder>\nstored prelude\n</system-reminder>' },
          {
            text: buildMcpServerInstructionsReminderFromEntries(
              new Map([['server-a', 'Use A.']]),
            )!,
          },
          {
            text: buildAddedMcpToolsReminder([
              {
                name: 'mcp__server-a__do',
                description: 'Does.',
                serverName: 'server-a',
              },
            ])!,
          },
        ],
      };
      const resumed = [stored, userText('resumed')];
      vi.mocked(getInitialChatHistory).mockResolvedValueOnce([resumed, []]);

      await client.startChat(resumed, SessionStartSource.Resume);

      const internals = client as unknown as {
        storedMcpInstructionBodies: string[];
        storedAnnouncedMcpToolNames: Set<string>;
      };
      expect(internals.storedMcpInstructionBodies).toHaveLength(1);
      expect(internals.storedAnnouncedMcpToolNames).toEqual(
        new Set(['mcp__server-a__do']),
      );
    });
    it('does not re-announce replayed MCP reminders but still announces changed instructions', () => {
      const instructions = buildMcpServerInstructionsReminderFromEntries(
        new Map([['server-a', 'Use A.']]),
      )!;
      const internals = client as unknown as {
        storedMcpInstructionBodies: string[];
        storedAnnouncedMcpToolNames: Set<string>;
        pendingMcpServerInstructions: Map<string, string>;
        pendingAddedMcpTools: Map<string, unknown>;
        queueMcpServerInstructionsReminder(
          instructions: ReadonlyMap<string, string>,
        ): void;
        queueAddedMcpToolsReminder(
          tools: ReadonlyArray<{
            name: string;
            description: string;
            serverName: string;
          }>,
        ): void;
      };
      internals.storedMcpInstructionBodies = [instructions];
      internals.storedAnnouncedMcpToolNames = new Set(['mcp__server-a__do']);

      internals.queueMcpServerInstructionsReminder(
        new Map([['server-a', 'Use A.']]),
      );
      internals.queueAddedMcpToolsReminder([
        {
          name: 'mcp__server-a__do',
          description: 'Does.',
          serverName: 'server-a',
        },
      ]);
      expect(internals.pendingMcpServerInstructions.size).toBe(0);
      expect(internals.pendingAddedMcpTools.size).toBe(0);
      expect(internals.storedMcpInstructionBodies).toEqual([]);

      internals.queueMcpServerInstructionsReminder(
        new Map([['server-a', 'Use A v2']]),
      );
      expect(internals.pendingMcpServerInstructions.size).toBe(1);
    });
    it('consumes only the replayed server sections already promoted', () => {
      const internals = client as unknown as {
        storedMcpInstructionBodies: string[];
        pendingMcpServerInstructions: Map<string, string>;
        queueMcpServerInstructionsReminder(
          instructions: ReadonlyMap<string, string>,
        ): void;
      };
      internals.storedMcpInstructionBodies = [
        buildMcpServerInstructionsReminderFromEntries(
          new Map([
            ['server-a', 'Use A.'],
            ['server-b', 'Use B.'],
          ]),
        )!,
      ];

      internals.queueMcpServerInstructionsReminder(
        new Map([['server-a', 'Use A.']]),
      );
      expect(internals.pendingMcpServerInstructions.size).toBe(0);
      expect(internals.storedMcpInstructionBodies).toHaveLength(1);
      expect(internals.storedMcpInstructionBodies[0]).not.toContain(
        '### server-a',
      );
      expect(internals.storedMcpInstructionBodies[0]).toContain('### server-b');

      internals.queueMcpServerInstructionsReminder(
        new Map([['server-b', 'Use B.']]),
      );
      expect(internals.pendingMcpServerInstructions.size).toBe(0);
      expect(internals.storedMcpInstructionBodies).toEqual([]);
    });
  });

  describe('refreshStartupContextReminder', () => {
    it('re-seeds MCP dedup from the rebuilt prelude', async () => {
      const prelude: Content = {
        role: 'user',
        parts: [
          {
            text: buildMcpServerInstructionsReminderFromEntries(
              new Map([['server-a', 'Use A.']]),
            )!,
          },
          {
            text: buildMcpServerInstructionsReminderFromEntries(
              new Map([['server-b', 'Use B.\n\n### payload']]),
            )!,
          },
          {
            text: buildAddedMcpToolsReminder([
              {
                name: 'mcp__server-a__do',
                description: 'Does.',
                serverName: 'server-a',
              },
            ])!,
          },
        ],
      };
      vi.mocked(
        mockConfig.getToolRegistry().getMcpServerInstructions,
      ).mockReturnValue(
        new Map([
          ['server-a', 'Use A.'],
          ['server-b', 'Use B.\n\n### payload'],
        ]),
      );
      const internals = client as unknown as {
        storedMcpInstructionBodies: string[];
        storedAnnouncedMcpToolNames: Set<string>;
        announcedMcpServerInstructions: Map<string, string>;
        announcedMcpToolNames: Set<string>;
        pendingRemovedMcpToolNames: Set<string>;
      };
      internals.storedMcpInstructionBodies = ['stale'];
      internals.storedAnnouncedMcpToolNames = new Set(['mcp__stale']);
      internals.announcedMcpToolNames = new Set([
        'mcp__server-a__revealed',
        'mcp__server-a__gone',
      ]);
      vi.mocked(mockConfig.getToolRegistry().getTool).mockImplementation(((
        name: string,
      ) => (name === 'mcp__server-a__revealed' ? {} : undefined)) as never);

      await refreshOver(
        [
          userText('<system-reminder>\nold prelude\n</system-reminder>'),
          userText('hello'),
        ],
        [prelude],
      );

      expect(internals.announcedMcpServerInstructions.get('server-a')).toBe(
        'Use A.',
      );
      expect(internals.announcedMcpServerInstructions.get('server-b')).toBe(
        'Use B.\n\n### payload',
      );
      expect(internals.announcedMcpToolNames).toContain('mcp__server-a__do');
      expect(internals.announcedMcpToolNames).toContain(
        'mcp__server-a__revealed',
      );
      expect(internals.announcedMcpToolNames).not.toContain(
        'mcp__server-a__gone',
      );
      expect(internals.pendingRemovedMcpToolNames).toContain(
        'mcp__server-a__gone',
      );
      expect(internals.storedMcpInstructionBodies).toEqual([]);
      expect(internals.storedAnnouncedMcpToolNames.size).toBe(0);
    });
    it('clears replay state when the rebuilt prelude is absent', () => {
      const internals = client as unknown as {
        storedMcpInstructionBodies: string[];
        storedAnnouncedMcpToolNames: Set<string>;
        announcedMcpToolNames: Set<string>;
        pendingRemovedMcpToolNames: Set<string>;
        resetMcpReminderDedupFromPrelude(prelude: Content | undefined): void;
      };
      internals.storedMcpInstructionBodies = ['stale'];
      internals.storedAnnouncedMcpToolNames = new Set(['mcp__stale']);
      internals.announcedMcpToolNames = new Set(['mcp__gone']);
      internals.pendingRemovedMcpToolNames = new Set(['mcp__pending']);
      const registry = mockConfig.getToolRegistry() as unknown as {
        getMcpClientManager: () => {
          getDiscoveryState: () => MCPDiscoveryState;
        };
      };
      registry.getMcpClientManager = vi.fn(() => ({
        getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
      }));
      vi.mocked(mockConfig.getToolRegistry().getTool).mockReturnValue(
        undefined,
      );

      internals.resetMcpReminderDedupFromPrelude(undefined);

      expect(internals.storedMcpInstructionBodies).toEqual([]);
      expect(internals.storedAnnouncedMcpToolNames.size).toBe(0);
      expect(internals.announcedMcpToolNames.size).toBe(0);
      expect(internals.pendingRemovedMcpToolNames).toContain('mcp__pending');
      expect(internals.pendingRemovedMcpToolNames).toContain('mcp__gone');
    });
    it('derives removals when discovery completed and the rebuilt prelude has no MCP', async () => {
      const prelude = userText('<system-reminder>\nno mcp\n</system-reminder>');
      const internals = client as unknown as {
        announcedMcpToolNames: Set<string>;
        pendingRemovedMcpToolNames: Set<string>;
      };
      internals.announcedMcpToolNames = new Set(['mcp__server-a__gone']);
      const registry = mockConfig.getToolRegistry() as unknown as {
        getMcpClientManager: () => {
          getDiscoveryState: () => MCPDiscoveryState;
        };
      };
      registry.getMcpClientManager = vi.fn(() => ({
        getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
      }));
      vi.mocked(mockConfig.getToolRegistry().getTool).mockReturnValue(
        undefined,
      );

      await refreshOver(
        [
          userText('<system-reminder>\nold prelude\n</system-reminder>'),
          userText('hello'),
        ],
        [prelude],
      );

      expect(internals.pendingRemovedMcpToolNames).toContain(
        'mcp__server-a__gone',
      );
    });
    it('keeps a revealed MCP tool tracked so a later disconnect is announced', async () => {
      const prelude: Content = {
        role: 'user',
        parts: [
          {
            text: buildMcpServerInstructionsReminderFromEntries(
              new Map([['server-a', 'Use A.']]),
            )!,
          },
        ],
      };
      vi.mocked(
        mockConfig.getToolRegistry().getMcpServerInstructions,
      ).mockReturnValue(new Map([['server-a', 'Use A.']]));
      vi.mocked(mockConfig.getToolRegistry().getTool).mockImplementation(((
        name: string,
      ) => (name === 'mcp__server-a__revealed' ? {} : undefined)) as never);
      const internals = client as unknown as {
        announcedMcpToolNames: Set<string>;
        pendingRemovedMcpToolNames: Set<string>;
        queueAddedMcpToolsReminder(
          tools: ReadonlyArray<{
            name: string;
            description: string;
            serverName: string;
          }>,
        ): void;
      };
      internals.announcedMcpToolNames = new Set(['mcp__server-a__revealed']);

      await refreshOver(
        [
          userText('<system-reminder>\nold prelude\n</system-reminder>'),
          userText('hello'),
        ],
        [prelude],
      );
      expect(internals.announcedMcpToolNames).toContain(
        'mcp__server-a__revealed',
      );

      vi.mocked(mockConfig.getToolRegistry().getTool).mockReturnValue(
        undefined,
      );
      internals.queueAddedMcpToolsReminder([]);
      expect(internals.pendingRemovedMcpToolNames).toContain(
        'mcp__server-a__revealed',
      );
    });
  });

  describe('restoreStartupContextAfterCompaction', () => {
    it('re-seeds MCP dedup from the rebuilt prelude', async () => {
      const prelude: Content = {
        role: 'user',
        parts: [
          {
            text: buildMcpServerInstructionsReminderFromEntries(
              new Map([['server-a', 'Use A.']]),
            )!,
          },
          {
            text: buildAddedMcpToolsReminder([
              {
                name: 'mcp__server-a__do',
                description: 'Does.',
                serverName: 'server-a',
              },
            ])!,
          },
        ],
      };
      vi.mocked(
        mockConfig.getToolRegistry().getMcpServerInstructions,
      ).mockReturnValue(new Map([['server-a', 'Use A.']]));
      const currentHistory: Content[] = [userText('summary')];
      const mockChat: Partial<LlmChat> = {
        getHistory: vi.fn(() => structuredClone(currentHistory)),
        getHistoryShallow: vi.fn(() => currentHistory.map((c) => ({ ...c }))),
        getCompletedToolCallIds: vi.fn().mockReturnValue([]),
        setHistory: vi.fn(),
      };
      client['chat'] = mockChat as LlmChat;
      const internals = client as unknown as {
        storedMcpInstructionBodies: string[];
        storedAnnouncedMcpToolNames: Set<string>;
        announcedMcpServerInstructions: Map<string, string>;
        announcedMcpToolNames: Set<string>;
      };
      internals.storedMcpInstructionBodies = ['stale'];
      internals.storedAnnouncedMcpToolNames = new Set(['mcp__stale']);
      vi.mocked(getInitialChatHistory).mockResolvedValueOnce([[prelude], []]);

      await client.restoreStartupContextAfterCompaction();

      expect(internals.announcedMcpServerInstructions.get('server-a')).toBe(
        'Use A.',
      );
      expect(internals.announcedMcpToolNames).toContain('mcp__server-a__do');
      expect(internals.storedMcpInstructionBodies).toEqual([]);
      expect(internals.storedAnnouncedMcpToolNames.size).toBe(0);
    });
  });

  describe('skill reminders', () => {
    const mockChat = {
      addHistory: vi.fn(),
      getHistory: vi.fn().mockReturnValue([]),
      setHistory: vi.fn(),
    };
    const priv = () =>
      client as unknown as {
        chat: typeof mockChat;
        announcedSkillReminderKeys: Set<string>;
        skillRemindersInitialized: boolean;
        drainSkillAndCommandReminders(): Promise<void>;
        seedSkillReminderDedupFromPrelude(prelude: Content): void;
      };
    const makeEntries = (names: string[]): AvailableSkillEntry[] =>
      names.map((name) => ({
        name,
        description: `desc-${name}`,
        level: 'project',
      }));
    const drainWith = (entries: AvailableSkillEntry[]) => {
      vi.mocked(collectAvailableSkillEntries).mockResolvedValue({
        availableSkills: [],
        pendingConditionalSkillNames: new Set(),
        modelInvocableCommands: [],
        entries,
      });
      return priv().drainSkillAndCommandReminders();
    };
    const addedText = () => mockChat.addHistory.mock.calls[0][0].parts[0].text;

    beforeEach(() => {
      vi.mocked(mockConfig.getSkillManager).mockReturnValue({
        listSkills: vi.fn().mockResolvedValue([]),
        getActivatedSkillNames: vi.fn().mockReturnValue(new Set<string>()),
      } as unknown as ReturnType<Config['getSkillManager']>);
      vi.mocked(mockConfig.getToolRegistry().getTool).mockImplementation(
        (name: string) =>
          name === ToolNames.SKILL ? ({} as never) : undefined,
      );
      priv().chat = mockChat;
      priv().announcedSkillReminderKeys = new Set();
      priv().skillRemindersInitialized = false;
      mockChat.addHistory.mockClear();
    });

    it('seeds from a replayed prelude listing instead of re-announcing it', async () => {
      priv().seedSkillReminderDedupFromPrelude({
        role: 'user',
        parts: [
          {
            text: [
              '<system-reminder>',
              'The following skills are available for use with the Skill tool.',
              '<available_skills>',
              '<skill>',
              '<name>',
              'skill-a',
              '</name>',
              '<location>',
              'project',
              '</location>',
              '</skill>',
              '</available_skills>',
              '</system-reminder>',
            ].join('\n'),
          },
        ],
      });

      await drainWith(makeEntries(['skill-a', 'skill-b']));

      expect(mockChat.addHistory).toHaveBeenCalledTimes(1);
      expect(addedText()).toContain('skill-b');
      expect(addedText()).not.toContain('desc-skill-a');
    });
  });
});
