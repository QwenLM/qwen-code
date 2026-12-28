/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { normalizeMcpSegment } from '../mcp/tools/mcp-names.js';
import { normalizeMessagesForAPI, normalizeRequestHistory } from '../protocol/provider/request-converter.js';
import { CONFIG_DIR } from '../utils/paths.js';
import {
  createAssistantMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import type {
  AttachmentMessage,
  Message,
  TranscriptAttachment,
  UserMessage,
} from '../protocol/transcript/message.js';
import { MCP_GET_TOOL_NAME } from '../tools/mcp-lazy/constants.js';
import { SKILL_TOOL_NAME } from '../tools/definitions/base-declarations.js';
import {
  PROJECT_INSTRUCTION_TOTAL_BYTES,
  formatInstructionReadHint,
  markProjectInstructionBytes,
  markProjectRuleRoots,
} from '../utils/projectInstructionBudget.js';
import {
  estimateContextBreakdown,
  heuristicTokenCounter,
  type ContextInspectionInput,
  type TokenCounter,
} from './index.js';

const counter = heuristicTokenCounter;

function input(overrides: Partial<ContextInspectionInput> = {}): ContextInspectionInput {
  return {
    systemPrompt: [], toolSchemas: [],
    projectionOptions: { targetModel: 'test' }, mcpServerNames: new Map(),
    connectedMcpInstructions: [], deferredSystemTools: [], deferredMcpTools: [], skillCatalog: [],
    customAgents: [], prefixMemoryFiles: [], conversationMessages: [],
    ...overrides,
  };
}

function attachment(payload: TranscriptAttachment): AttachmentMessage {
  return { type: 'attachment', uuid: 'attachment', timestamp: '2026-12-01', attachment: payload };
}

function call(id: string, name: string, args: Record<string, unknown>) {
  return createAssistantMessage({
    messageId: id, model: 'test',
    blocks: [{ type: 'tool_use', id, name, input: args }],
  });
}

function result(id: string, text: string, isError = false, metadata?: unknown): UserMessage {
  return {
    ...createUserMessage([{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }]),
    toolUseResult: metadata,
  };
}

function skillTurn(
  id: string,
  body: string,
  metadata?: unknown,
  invokedSkill?: UserMessage['invokedSkill'],
): Message[] {
  return [
    call(id, SKILL_TOOL_NAME, { skill: 'review' }),
    result(id, 'Launching skill: review', false, metadata),
    createUserMessage(body, { isMeta: true, invokedSkill }),
  ];
}

function slashTags(name = 'review') {
  return `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>current input</command-args>`;
}

function projectedTokens(messages: readonly Message[], options = input().projectionOptions) {
  return counter.countProjectedMessages(normalizeMessagesForAPI(messages, options));
}

function freeze(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  Object.values(value).forEach(freeze);
  Object.freeze(value);
}

describe('estimateContextBreakdown', () => {
  it('routes all raw estimates through an injected counter and honors projection options', () => {
    const substitute: TokenCounter = {
      countText: vi.fn(() => 0.25),
      countSystemPrompt: vi.fn(() => 7.5),
      countToolSchema: vi.fn(() => 2.5),
      countProjectedMessages: vi.fn(() => 3.75),
    };
    const data = input({
      systemPrompt: [{ type: 'text', text: 'system' }],
      toolSchemas: [{ name: 'Read' }, { name: 'mcp__server__lookup' }],
      connectedMcpInstructions: [{ serverKey: 'server', serverName: 'Server', renderedText: 'instructions' }],
      skillCatalog: [{ name: 'review', source: 'project', renderedLine: '- review: description' }],
      customAgents: [{ agentType: 'worker', source: 'project', renderedLine: '- worker: description' }],
      prefixMemoryFiles: [{ label: 'SDK memory', fileType: 'sdk_memory', scope: 'sdk', renderedText: 'memory' }],
      deferredSystemTools: [{ name: 'NotebookEdit', definition: { name: 'NotebookEdit', description: 'Full definition' } }],
      deferredMcpTools: [{ name: 'mcp__server__read', serverKey: 'server', serverName: 'Server', definition: { name: 'mcp__server__read' } }],
      conversationMessages: [createUserMessage('hello')],
      projectionOptions: { targetModel: 'different', targetCustomProviderId: 'custom' },
    });
    const buckets = estimateContextBreakdown(data, substitute);
    expect(buckets.systemPromptTokens).toBe(7.5);
    expect(buckets.systemTools[0].rawTokens).toBe(2.5);
    expect(buckets.mcpTools[0].rawTokens).toBe(2.5);
    expect(buckets.deferredMcpTools[0].rawTokens).toBe(2.5);
    expect(buckets.deferredSystemTools).toEqual([{ name: 'NotebookEdit', label: 'NotebookEdit', rawTokens: 2.5 }]);
    expect(buckets.skills.map((item) => item.rawTokens)).toEqual([0.25]);
    expect(buckets.mcpInstructions[0].rawTokens).toBe(0.25);
    expect(buckets.customAgents[0].rawTokens).toBe(0.25);
    expect(buckets.memoryFiles[0].rawTokens).toBe(0.25);
    expect(buckets.rawMessagesTokens).toBe(3.75);
    expect(substitute.countSystemPrompt).toHaveBeenCalledWith(data.systemPrompt);
    expect(substitute.countProjectedMessages).toHaveBeenCalledExactlyOnceWith(
      normalizeMessagesForAPI(data.conversationMessages, data.projectionOptions),
    );
    expect(substitute.countToolSchema).toHaveBeenCalledTimes(4);
    expect(substitute.countText).toHaveBeenCalledTimes(4);
  });

  it('produces zero raw message weight for empty or non-projecting history', () => {
    for (const history of [
      [],
      [createUserMessage('')],
      [createUserMessage('hidden', { isVirtual: true })],
      [{ type: 'system', subtype: 'compact_boundary', content: '', level: 'info', uuid: 'boundary', timestamp: 'now' } satisfies Message],
    ]) {
      expect(estimateContextBreakdown(input({ conversationMessages: history })).rawMessagesTokens).toBe(0);
    }
  });

  it('uses only declared model-facing tools and preserves MCP keys, labels and references', () => {
    const key = normalizeMcpSegment('中文连接器');
    const name = `mcp__${key}__lookup`;
    const raw = estimateContextBreakdown(input({
      toolSchemas: [{ name: 'CodeMode' }, { name }],
      mcpServerNames: new Map([[key, '中文连接器']]),
      connectedMcpInstructions: [{ serverKey: key, serverName: '中文连接器', renderedText: '当前指令' }],
      deferredMcpTools: [{ name: `mcp__${key}__read`, serverKey: key, serverName: '中文连接器', definition: { name: 'read', description: 'full definition' } }],
    }));
    expect(raw.systemTools.map((tool) => tool.name)).toEqual(['CodeMode']);
    expect(raw.mcpTools).toEqual([{ name, label: 'lookup', serverKey: key, serverName: '中文连接器', rawTokens: counter.countToolSchema({ name }) }]);
    expect(raw.mcpInstructions).toEqual([{ label: '中文连接器', serverKey: key, serverName: '中文连接器', rawTokens: 4 }]);
    expect(raw.deferredMcpTools[0]).toMatchObject({ label: 'read', serverKey: key, serverName: '中文连接器', isMcpGetCalled: false });
    expect(raw.deferredMcpTools[0].rawTokens).toBeGreaterThan(0);
  });

  it('separates listings, prefix and dynamic memory while leaving actual outputs in messages', () => {
    const retained: Message[] = [
      createUserMessage('Read memory output'),
      attachment({
        type: 'relevant_memories',
        files: [
          { filePath: '/memory/a', content: 'dynamic memory', memoryType: 'jit' },
          { filePath: '/memory/AGENTS.local.md', content: 'local dynamic', memoryType: 'jit', unbudgeted: true },
          { filePath: '/plugins/demo/rules/security.md', content: 'plugin rule body', memoryType: 'jit', rule: true, ruleGlobBaseDir: '/repo' },
        ],
      }),
      attachment({ type: 'edited_text_file', filename: '/memory/a', snippet: 'edited memory' }),
      call('mcp', 'mcp_call', { toolName: 'mcp__s__read', arguments: {} }),
      result('mcp', 'ordinary MCP output'),
      call('code', 'CodeMode', { code: 'getSchema()' }),
      result('code', 'CodeMode schema output'),
    ];
    const raw = estimateContextBreakdown(input({
      prefixMemoryFiles: [
        { label: 'Project rules', path: '/project/AGENTS.md', fileType: 'instruction', scope: 'project', renderedText: 'processed import content' },
        { label: 'SDK memory', fileType: 'sdk_memory', scope: 'sdk', renderedText: 'SDK text' },
      ],
      skillCatalog: [{ name: 'review', renderedLine: '- review: visible truncated description' }],
      connectedMcpInstructions: [{ serverKey: 's', serverName: 'Server', renderedText: 'current instructions' }],
      conversationMessages: [
        attachment({ type: 'skill_listing', content: 'old listing', names: ['old'], skillCount: 1, isInitial: true }),
        attachment({ type: 'mcp_instructions_delta', added: [], removed: [] }),
        ...retained,
      ],
    }));
    const strippedRetained = retained.map((message, index) =>
      index === 1
        ? attachment({
            type: 'relevant_memories',
            files: [
              { filePath: '/memory/a', content: '', memoryType: 'jit' },
              { filePath: '/memory/AGENTS.local.md', content: '', memoryType: 'jit', unbudgeted: true },
              { filePath: '/plugins/demo/rules/security.md', content: '', memoryType: 'jit', rule: true, ruleGlobBaseDir: '/repo' },
            ],
          })
        : message);
    expect(raw.rawMessagesTokens).toBe(projectedTokens(strippedRetained));
    expect(raw.memoryFiles).toEqual([
      { label: 'Project rules', path: '/project/AGENTS.md', fileType: 'instruction', scope: 'project', rawTokens: counter.countText('processed import content') },
      { label: 'SDK memory', fileType: 'sdk_memory', scope: 'sdk', rawTokens: counter.countText('SDK text') },
      { label: 'a', path: '/memory/a', fileType: 'instruction', scope: 'project', rawTokens: counter.countText('dynamic memory') },
      { label: 'AGENTS.local.md', path: '/memory/AGENTS.local.md', fileType: 'instruction', scope: 'local', rawTokens: counter.countText('local dynamic') },
      { label: 'security.md', path: '/plugins/demo/rules/security.md', fileType: 'instruction', scope: 'plugin', rawTokens: counter.countText('plugin rule body') },
    ]);
    expect(raw.skills[0]).not.toHaveProperty('source');
  });

  it('peels one exact current Agent line while preserving old, duplicate, removed and builtin entries', () => {
    const oldLine = '- worker: old description';
    const currentLine = '- worker: current description';
    const first = attachment({
      type: 'agent_listing_delta', addedTypes: ['worker', 'builtin', 'removed', 'unknown'],
      addedLines: [oldLine, '- builtin: definition', '- removed: definition', '- unknown: no definition'],
      removedTypes: [], isInitial: true, showConcurrencyNote: true,
    });
    const update = attachment({
      type: 'agent_listing_delta', addedTypes: ['worker', 'worker', 'builtin'],
      addedLines: [currentLine, currentLine, '- builtin: definition'], removedTypes: ['removed'],
      isInitial: false, showConcurrencyNote: true,
    });
    const history = [first, update, { ...update, uuid: 'duplicate' }];
    const data = input({
      customAgents: [
        { agentType: 'worker', source: 'plugin', renderedLine: currentLine },
        { agentType: 'builtin', source: 'built-in', renderedLine: '- builtin: definition' },
        { agentType: 'unknown', source: '', renderedLine: '- unknown: no definition' },
      ],
      conversationMessages: history,
    });
    const original = structuredClone(data);
    freeze(data);
    const raw = estimateContextBreakdown(data);
    const peeled = { ...update, attachment: { ...update.attachment, addedLines: [currentLine, '- builtin: definition'] } };
    expect(raw.rawMessagesTokens).toBe(projectedTokens([first, peeled, history[2]]));
    expect(raw.customAgents).toEqual([{ agentType: 'worker', label: 'worker', source: 'plugin', rawTokens: counter.countText(currentLine) }]);
    expect(data).toEqual(original);
  });

  it('does not remove Agent text just because the name matches or the current definition is missing', () => {
    const history = [attachment({
      type: 'agent_listing_delta', addedTypes: ['worker', 'unknown'],
      addedLines: ['- worker: old source and description', '- unknown: historical'],
      removedTypes: [], isInitial: false, showConcurrencyNote: false,
    })];
    expect(estimateContextBreakdown(input({
      customAgents: [{ agentType: 'worker', source: 'project', renderedLine: '- worker: new source and description' }],
      conversationMessages: history,
    })).rawMessagesTokens).toBe(projectedTokens(history));
  });

  it('attributes invokedSkill bodies and invoked_skills attachments to loaded skills while keeping untagged history in messages', () => {
    const toolTurn = skillTurn(
      'tool',
      'tool skill instructions',
      {
        success: true,
        status: 'inline',
        commandName: 'review',
        source: 'project',
      },
      { name: 'review', path: '/project/.qoder/skills/review/SKILL.md' },
    );
    const slashHeader = createUserMessage(slashTags('manual-only'));
    const slashBody = createUserMessage('slash skill instructions', {
      isMeta: true,
      invokedSkill: {
        name: 'manual-only',
        path: '/user/.qoder/skills/manual-only/SKILL.md',
      },
    });
    const elidedRef = createUserMessage(
      'Skill /review is already loaded above; instructions unchanged.',
      { isMeta: true },
    );
    const legacyUntagged = createUserMessage('legacy untagged meta body', {
      isMeta: true,
    });
    const compactSkills = attachment({
      type: 'invoked_skills',
      skills: [
        { name: 'review', path: '/SKILL.md', content: 'recovered body' },
      ],
    });
    const history: Message[] = [
      ...toolTurn,
      slashHeader,
      slashBody,
      elidedRef,
      legacyUntagged,
      compactSkills,
    ];
    const original = structuredClone(history);
    freeze(history);

    const raw = estimateContextBreakdown(input({
      skillCatalog: [{ name: 'review', source: 'project', renderedLine: '- review: current' }],
      skillSources: new Map([
        ['review', 'project'],
        ['manual-only', 'user'],
      ]),
      conversationMessages: history,
    }));

    expect(raw.skills).toEqual([
      { name: 'review', label: 'review', role: 'catalog', source: 'project', rawTokens: counter.countText('- review: current') },
      { name: 'review', label: 'review', role: 'loaded', source: 'project', rawTokens: counter.countText('tool skill instructions') },
      { name: 'manual-only', label: 'manual-only', role: 'loaded', source: 'user', rawTokens: counter.countText('slash skill instructions') },
      { name: 'review', label: 'review', role: 'loaded', source: 'project', rawTokens: counter.countText('recovered body') },
    ]);
    const strippedCompact = {
      ...compactSkills,
      attachment: {
        ...compactSkills.attachment,
        skills: [{ name: 'review', path: '/SKILL.md', content: '' }],
      },
    };
    expect(raw.rawMessagesTokens).toBe(
      projectedTokens([
        toolTurn[0],
        toolTurn[1],
        slashHeader,
        elidedRef,
        legacyUntagged,
        strippedCompact,
      ]),
    );
    expect(history).toEqual(original);
  });

  it('ignores invokedSkill on virtual or compact-summary messages', () => {
    const history: Message[] = [
      createUserMessage('virtual body', {
        isMeta: true,
        isVirtual: true,
        invokedSkill: { name: 'review', path: '/SKILL.md' },
      }),
      createUserMessage('summary body', {
        isCompactSummary: true,
        invokedSkill: { name: 'review', path: '/SKILL.md' },
      }),
    ];
    const raw = estimateContextBreakdown(input({
      skillSources: new Map([['review', 'project']]),
      conversationMessages: history,
    }));
    expect(raw.skills).toEqual([]);
    expect(raw.rawMessagesTokens).toBe(projectedTokens(history));
  });

  it.each([
    { name: 'success', tool: MCP_GET_TOOL_NAME, isError: false, payload: 'schema', expected: true },
    { name: 'error flag', tool: MCP_GET_TOOL_NAME, isError: true, payload: 'schema', expected: false },
    { name: 'failed lookup', tool: MCP_GET_TOOL_NAME, isError: false, payload: 'Error: tool not found', expected: false },
    { name: 'mismatched name', tool: MCP_GET_TOOL_NAME, isError: false, payload: 'mismatch', expected: false },
    { name: 'incomplete result', tool: MCP_GET_TOOL_NAME, isError: false, payload: '{}', expected: false },
    { name: 'ordinary call', tool: 'mcp_call', isError: false, payload: 'schema', expected: false },
    { name: 'CodeMode', tool: 'CodeMode', isError: false, payload: 'schema', expected: false },
  ])('verifies ordinary mcp_get retained success only: $name', (test) => {
    const name = 'mcp__s__lookup';
    const payload = JSON.stringify({ name: test.payload === 'mismatch' ? 'mcp__s__other' : name, inputSchema: { type: 'object' }, serverName: 's', originalName: 'lookup' });
    const history = [
      call('get', test.tool, { toolName: name }),
      result('get', ['schema', 'mismatch'].includes(test.payload) ? payload : test.payload, test.isError),
    ];
    const raw = estimateContextBreakdown(input({
      deferredMcpTools: [{ name, serverKey: 's', serverName: 'Server', definition: { name } }],
      conversationMessages: history,
    }));
    expect(raw.deferredMcpTools[0].isMcpGetCalled).toBe(test.expected);
    expect(raw.mcpTools).toEqual([]);
    expect(raw.rawMessagesTokens).toBe(projectedTokens(history));
  });

  it('does not infer successful mcp_get from a missing, orphaned or virtual result', () => {
    const name = 'mcp__s__lookup';
    const payload = JSON.stringify({ name, inputSchema: {}, serverName: 's', originalName: 'lookup' });
    for (const history of [
      [call('get', MCP_GET_TOOL_NAME, { toolName: name })],
      [result('get', payload)],
      [call('get', MCP_GET_TOOL_NAME, { toolName: name }), { ...result('get', payload), isVirtual: true }],
    ]) {
      const raw = estimateContextBreakdown(input({
        deferredMcpTools: [{ name, serverKey: 's', serverName: 'Server', definition: { name } }],
        conversationMessages: history,
      }));
      expect(raw.deferredMcpTools[0].isMcpGetCalled).toBe(false);
    }
  });

  it('recognizes successful mcp_get even when projection appends dynamic memory', () => {
    const name = 'mcp__s__lookup';
    const history = [
      call('get', MCP_GET_TOOL_NAME, { toolName: name }),
      result('get', JSON.stringify({ name, inputSchema: {}, serverName: 's', originalName: 'lookup' })),
      attachment({ type: 'relevant_memories', files: [{ filePath: '/memory/a', content: 'dynamic memory', memoryType: 'project' }] }),
    ];
    const raw = estimateContextBreakdown(input({
      deferredMcpTools: [{ name, serverKey: 's', serverName: 'Server', definition: { name } }],
      conversationMessages: history,
    }));
    expect(raw.deferredMcpTools[0].isMcpGetCalled).toBe(true);
    expect(raw.memoryFiles).toEqual([
      { label: 'a', path: '/memory/a', fileType: 'instruction', scope: 'project', rawTokens: counter.countText('dynamic memory') },
    ]);
    const stripped = [
      history[0], history[1],
      attachment({ type: 'relevant_memories', files: [{ filePath: '/memory/a', content: '', memoryType: 'project' }] }),
    ];
    expect(raw.rawMessagesTokens).toBe(projectedTokens(stripped));
  });

  it('applies project instruction budgets and rule roots before attributing dynamic memories', () => {
    const remainingAgentsBytes = 100;
    const prefix = markProjectRuleRoots(
      markProjectInstructionBytes(createUserMessage('startup prefix'), {
        agentsMd: PROJECT_INSTRUCTION_TOTAL_BYTES.agentsMd - remainingAgentsBytes,
        rules: 0,
      }),
      ['/repo'],
    );
    const activeBody = 'a'.repeat(500);
    const omittedBody = 'b'.repeat(500);
    const history: Message[] = [
      attachment({
        type: 'relevant_memories',
        files: [
          { filePath: '/repo/packages/app/AGENTS.md', content: activeBody, memoryType: 'project' },
          { filePath: '/repo/packages/other/AGENTS.md', content: omittedBody, memoryType: 'project' },
          { filePath: `/repo/packages/app/${CONFIG_DIR}/rules/legacy.md`, content: 'legacy rule', memoryType: 'project' },
        ],
      }),
      attachment({
        type: 'edited_text_file',
        filename: '/repo/AGENTS.md',
        snippet: 'e'.repeat(500),
        projectInstruction: true,
      }),
    ];
    const data = input({
      prefixMessages: [prefix],
      workingDirectory: '/repo/packages/app',
      conversationMessages: history,
    });
    freeze(data);
    const raw = estimateContextBreakdown(data);
    const expectedTruncated = `${'a'.repeat(remainingAgentsBytes)}\n\n${formatInstructionReadHint('/repo/packages/app/AGENTS.md', true)}`;
    expect(raw.memoryFiles).toEqual([
      {
        label: 'AGENTS.md',
        path: '/repo/packages/app/AGENTS.md',
        fileType: 'instruction',
        scope: 'project',
        rawTokens: counter.countText(expectedTruncated),
      },
    ]);
    // Omitted AGENTS.md stays as its short read hint in messages (not memoryFiles);
    // legacy subdirectory rule is dropped; edited_text_file stays in messages with empty bounded snippet.
    const expectedRemaining: Message[] = [
      attachment({
        type: 'relevant_memories',
        files: [
          { filePath: '/repo/packages/app/AGENTS.md', content: '', memoryType: 'project' },
          {
            filePath: '/repo/packages/other/AGENTS.md',
            content: formatInstructionReadHint('/repo/packages/other/AGENTS.md', false),
            memoryType: 'project',
          },
        ],
      }),
      attachment({
        type: 'edited_text_file',
        filename: '/repo/AGENTS.md',
        snippet: '',
        truncationReason: 'project_instructions',
        projectInstruction: true,
      }),
    ];
    expect(raw.rawMessagesTokens).toBe(
      counter.countProjectedMessages(normalizeRequestHistory(expectedRemaining, { targetModel: 'test' })),
    );
  });
});
