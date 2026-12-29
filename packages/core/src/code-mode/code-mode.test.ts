/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Tool } from '@google/genai';
import { AnthropicContentConverter } from '../core/anthropicContentGenerator/converter.js';
import { convertLlmToolsToOpenAI } from '../core/openaiContentGenerator/converter.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ReadFileTool } from '../tools/read-file.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import {
  buildExecDescription,
  getToolExposure,
  isCodeModeToolCallAllowed,
  planCodeModeBindings,
  type CodeModeBindingPlan,
  describeCodeModeBinding,
} from '../tools/code-mode.js';
import { executeCodeMode } from './host-client.js';
import { CodeModeSession } from './session.js';
import {
  CODE_MODE_MAX_CONTROL_FRAME_BYTES,
  CODE_MODE_MAX_FRAME_BYTES,
  CODE_MODE_MAX_OUTPUT_CHARS,
  encodeFrame,
  FrameDecoder,
  type HostMessage,
  type ParentMessage,
} from './protocol.js';
import {
  getCodeModeResultProjection,
  codeModeFields,
  shellReceipt,
  runWithCodeModeFields,
  getCurrentToolCallSource,
  type ToolCallRuntimeContext,
} from './tool-call-runtime.js';

function plan(...jsNames: string[]): CodeModeBindingPlan {
  return {
    bindings: jsNames.map((jsName) => ({
      name: jsName,
      jsName,
      description: `${jsName} description`,
      parametersJsonSchema: { type: 'object' },
      deferred: false,
    })),
    collisions: [],
  };
}

function runtime(
  dispatch: ToolCallRuntimeContext['dispatch'],
): ToolCallRuntimeContext {
  return { parentCallId: 'parent', dispatch };
}

/** Runs `source` against `bindingPlan`, sending nested calls to `dispatch`. */
function runWith(
  source: string,
  bindingPlan: CodeModeBindingPlan,
  dispatch: ToolCallRuntimeContext['dispatch'],
  options?: Parameters<typeof executeCodeMode>[4],
) {
  return executeCodeMode(
    source,
    bindingPlan,
    runtime(dispatch),
    new AbortController().signal,
    options,
  );
}

/** Runs `source` with no bound tools; a nested dispatch would throw. */
function run(source: string, options?: Parameters<typeof executeCodeMode>[4]) {
  return runWith(
    source,
    plan(),
    async () => {
      throw new Error('unused');
    },
    options,
  );
}

function success(callId: string, name: string, output: string) {
  return { callId, name, status: 'success' as const, output };
}

/** A registry (CodeModeOnly unless `config` says otherwise) of MockTools. */
function registryWith(
  names: string[],
  config?: Parameters<typeof makeFakeConfig>[0],
  params?: Record<string, unknown>,
) {
  const registry = new ToolRegistry(
    makeFakeConfig(config ?? { codeModeOnly: true }),
  );
  for (const name of names) {
    registry.registerTool(new MockTool({ name, params }));
  }
  return registry;
}

describe('CodeModeOnly exposure', () => {
  const directTools = [
    'ask_user_question',
    'agent',
    'enter_plan_mode',
    'exit_plan_mode',
    'structured_output',
    'create_sub_session',
    'list_sub_sessions',
    'wait_sub_sessions',
    'autofix_pr',
    'enter_worktree',
    'exit_worktree',
    'send_message',
    'speak_to_user',
    'wait_threads',
  ];
  const migratedTools = [
    'get_goal',
    'list_agents',
    'task_create',
    'task_update',
    'task_list',
    'task_stop',
    'team_create',
    'team_delete',
    'team_plan_approval',
    'request_shutdown',
    'list_threads',
    'read_thread',
    'send_message_to_thread',
    'create_thread',
    'skill',
    'update_goal',
    'capture_screen_context',
    'todo_write',
    'report_findings',
    'cron_create',
    'cron_list',
    'cron_delete',
    'loop_wakeup',
    'monitor',
    'workflow',
  ];

  it.each(directTools)('keeps %s directly callable only', (name) => {
    expect(getToolExposure(name)).toBe('direct-only');
    expect(isCodeModeToolCallAllowed(name, 'model')).toBe(true);
    expect(isCodeModeToolCallAllowed(name, 'code_mode')).toBe(false);
  });

  it.each(migratedTools)(
    'exposes %s through exec with scoped permissions',
    (name) => {
      expect(getToolExposure(name)).toBe('code-mode-callable');
      expect(isCodeModeToolCallAllowed(name, 'model')).toBe(false);
      expect(isCodeModeToolCallAllowed(name, 'code_mode')).toBe(true);
      expect(isCodeModeToolCallAllowed(name, 'code_mode', new Set())).toBe(
        false,
      );
      expect(
        isCodeModeToolCallAllowed(name, 'code_mode', new Set([name])),
      ).toBe(true);
    },
  );

  it('keeps tool_call hidden and exec non-nestable', () => {
    for (const name of ['tool_call', 'tool_search']) {
      expect(getToolExposure(name)).toBe('hidden');
      expect(isCodeModeToolCallAllowed(name, 'model')).toBe(false);
      expect(isCodeModeToolCallAllowed(name, 'code_mode')).toBe(false);
    }
    expect(getToolExposure('exec')).toBe('exec');
    expect(isCodeModeToolCallAllowed('exec', 'code_mode')).toBe(false);
  });

  it('moves management and context tools out of top-level declarations', () => {
    const registry = registryWith([...directTools, ...migratedTools, 'exec']);
    const declarations = registry.getFunctionDeclarations();
    expect(declarations.map((declaration) => declaration.name).sort()).toEqual(
      [...directTools, 'exec'].sort(),
    );
    const description = declarations.find(
      (declaration) => declaration.name === 'exec',
    )?.description;
    for (const name of migratedTools)
      expect(description).toContain(`tools.${name}(args:`);
    expect(description).toContain(
      'are not automatically added to the exec response',
    );
    expect(description).toContain('Use text(value) to return text');
    expect(description).toContain(
      'bare return values and successful script completion produce no output',
    );
    expect(description).toContain('terminal update_goal');
  });

  it('registers exec only when CodeModeOnly is enabled', async () => {
    const direct = makeFakeConfig();
    const directRegistry = await direct.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    const codeMode = makeFakeConfig({ codeModeOnly: true });
    const codeModeRegistry = await codeMode.createToolRegistry(undefined, {
      skipDiscovery: true,
    });

    expect(directRegistry.getAllToolNames()).not.toContain('exec');
    expect(codeModeRegistry.getAllToolNames()).toContain('exec');
    expect(codeModeRegistry.getAllToolNames()).not.toContain('tool_search');
    expect(directRegistry.getAllToolNames()).toContain('tool_search');
  });

  it('describes every eager binding, defers the rest to the runtime catalog, and keeps controls at top level', async () => {
    const registry = await makeFakeConfig({
      codeModeOnly: true,
    }).createToolRegistry(undefined, { skipDiscovery: true });
    await registry.warmAll();
    registry.registerTool(new MockTool({ name: 'test-dynamic' }));
    const { bindings } = registry.getCodeModeBindingPlan();
    const eager = buildExecDescription({ bindings, collisions: [] });
    const declared = registry.getFunctionDeclarations().map(({ name }) => name);
    const nativeFields: Record<string, string> = {
      glob: 'paths: string[]',
      run_shell_command: 'exit_code?: number',
      grep_search: 'matches: Array<',
      list_directory: 'entries: Array<',
      read_file: 'nextOffset?: number',
      get_goal: 'active?: boolean',
    };
    expect(bindings.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'test-dynamic',
        'read_file',
        'glob',
        'grep_search',
        'run_shell_command',
      ]),
    );
    for (const binding of bindings) {
      const signature = describeCodeModeBinding(binding);
      // A deferred binding is discoverable inside the runtime through
      // ALL_TOOLS instead of being described up front, while its signature
      // keeps the typed result shape either way (#19049).
      if (binding.deferred) {
        expect(eager).not.toContain(signature);
      } else {
        expect(eager).toContain(signature);
      }
      expect(signature).toContain(
        nativeFields[binding.name] ??
          binding.codeModeResultSignature ??
          'Promise<CodeModeToolResult>;',
      );
      if (binding.name === 'read_file') {
        expect(signature).toContain('rawText?: string');
        expect(signature).toContain('lastLineIncomplete?: boolean');
      }
      expect(declared).not.toContain(binding.name);
    }
    expect(bindings.some((binding) => binding.deferred)).toBe(true);
    expect(eager).toContain('ALL_TOOLS');
    expect(eager).toContain('t.signature');
    for (const name of declared) {
      expect(['exec', 'direct-only']).toContain(getToolExposure(name!));
    }
    expect(eager).toContain('Pass a glob path directly to read_file');
    expect(eager).toContain('For run_shell_command');

    for (const name of Object.keys(nativeFields)) {
      registry.registerTool(new MockTool({ name }));
    }
    const overrides = registry.getCodeModeBindingPlan();
    for (const name of Object.keys(nativeFields)) {
      const binding = overrides.bindings.find((entry) => entry.name === name)!;
      expect(describeCodeModeBinding(binding)).toContain(
        'Promise<CodeModeToolResult>;',
      );
    }
    const description = buildExecDescription(overrides);
    expect(description).not.toContain('Pass a glob path directly to read_file');
    expect(description).not.toContain('For run_shell_command');
  });

  it('declares search fields and resolves local MCP output schema references', () => {
    const bindings = plan(
      'glob',
      'grep_search',
      'mcp__reports__get',
      'read_file',
    );
    bindings.bindings[0].codeModeResultKind = 'paths';
    bindings.bindings[1].codeModeResultKind = 'matches';
    bindings.bindings[2].mcpOutput = {
      schema: {
        type: 'object',
        required: ['rows'],
        properties: {
          rows: { type: 'array', items: { $ref: '#/$defs/row' } },
        },
        $defs: {
          row: {
            type: 'object',
            required: ['count'],
            properties: { count: { type: 'integer' } },
          },
        },
      },
    };
    const description = buildExecDescription(bindings);
    expect(description).toMatch(
      /tools\.glob\(args:.*paths: string\[\]; truncated: boolean/,
    );
    expect(description).toMatch(
      /tools\.grep_search\(args:.*matches: Array<\{ path: string; line: number; text: string/,
    );
    expect(description).toMatch(
      /tools\.mcp__reports__get\(args:.*structuredContent\?: \{ "rows": Array<\{ "count": number \}> \}/,
    );
    expect(description).toMatch(
      /tools\.read_file\(args:.*Promise<CodeModeToolResult>;/,
    );
  });

  it('includes sibling properties alongside MCP output schema compositions', () => {
    const bindings = plan('mcp__reports__get');
    bindings.bindings[0].mcpOutput = {
      schema: {
        properties: { rows: { type: 'array', items: { type: 'string' } } },
        required: ['rows'],
        allOf: [
          {
            $ref: '#/$defs/base',
            properties: { active: { type: 'boolean' } },
            required: ['active'],
          },
        ],
        $defs: {
          base: {
            properties: { version: { type: 'integer' } },
            required: ['version'],
          },
        },
      },
    };
    const declaration = buildExecDescription(bindings);
    for (const field of [
      '"rows": Array<string>',
      '"active": boolean',
      '"version": number',
    ]) {
      expect(declaration).toContain(field);
    }
  });

  it('withholds the original structured payload after receipt replacement', () => {
    const data = { paths: ['/original'], truncated: false };
    const project = getCodeModeResultProjection({
      llmContent: 'Found /original',
      returnDisplay: '',
      codeModeData: data,
    })!;
    expect(project('Found /original\nHook advice')).toMatchObject(data);
    expect(project('Summary')).toEqual({
      output: 'Summary',
      paths: [],
      truncated: true,
    });
    const mcp = getCodeModeResultProjection({
      llmContent: '{"total":2}',
      returnDisplay: '',
      codeModeData: { structuredContent: { total: 2 } },
    })!;
    expect(mcp('Summary')).toEqual({ output: 'Summary', truncated: true });
    const background = shellReceipt('Task started with private paths', '', {
      task_id: 'task1',
      output_file: '/out',
      status_file: '/status',
    });
    expect(background('Replaced')).toEqual({
      output: '',
      truncated: true,
      notices: ['Replaced'],
    });
  });

  it('only attaches producer fields to a complete public text receipt within the shared budget', () => {
    const build = vi.fn(() => ({ sourceId: 'r1' }));
    expect(codeModeFields(build)).toEqual({});
    expect(build).not.toHaveBeenCalled();
    const data = runWithCodeModeFields(() => {
      expect(getCurrentToolCallSource()).toBeUndefined();
      return codeModeFields(build);
    });
    const project = getCodeModeResultProjection({
      llmContent: [
        { text: 'public' },
        { inlineData: { mimeType: 'image/png', data: 'YQ==' } },
        { text: 'receipt' },
      ],
      returnDisplay: 'private UI',
      ...data,
    })!;
    expect(project('public\nreceipt\npost-hook notice')).toEqual({
      sourceId: 'r1',
      output: 'public\nreceipt\npost-hook notice',
    });
    for (const output of [
      'public',
      'rewritten',
      'public\nreceipt' + 'a'.repeat(100_000),
    ]) {
      expect(project(output)).toEqual({ output, truncated: true });
    }
  });

  it('retains blank receipt fields only for the original text or the scheduler marker', () => {
    const marker = '(read_file completed with no output)';
    const fields = { totalLines: 1, totalLinesExact: true, truncated: false };
    for (const receipt of ['', '  ']) {
      const project = getCodeModeResultProjection(
        {
          llmContent: receipt,
          returnDisplay: '',
          codeModeData: { fields },
        },
        marker,
      )!;
      for (const output of [receipt, marker, marker + '\nnotice']) {
        expect(project(output)).toEqual({ ...fields, output });
      }
      for (const output of [
        'replacement',
        '(other completed with no output)',
        marker + 'changed',
      ]) {
        expect(project(output)).toEqual({ output, truncated: true });
      }
    }
  });

  it('keeps Direct declarations unchanged', () => {
    const registry = new ToolRegistry(makeFakeConfig());
    for (const name of ['read_file', 'tool_search', 'agent']) {
      registry.registerTool(new MockTool({ name }));
    }

    expect(registry.getFunctionDeclarations().map((item) => item.name)).toEqual(
      ['agent', 'read_file', 'tool_search'],
    );
  });

  it('exposes exec and direct controls while retaining ordinary and hidden tools', () => {
    const registry = registryWith([
      'read_file',
      'tool_search',
      'ask_user_question',
      'agent',
      'exec',
    ]);

    const declarations = registry.getFunctionDeclarations();
    expect(declarations.map((item) => item.name)).toEqual([
      'agent',
      'ask_user_question',
      'exec',
    ]);
    const exec = declarations.find((item) => item.name === 'exec');
    expect(exec?.description).toContain('tools.read_file');
    expect(exec?.description).not.toContain('tools.tool_search');
    expect(registry.getAllToolNames()).toEqual(
      expect.arrayContaining(['read_file', 'tool_search']),
    );
  });

  it('describes persistence only for the main session', () => {
    const config = makeFakeConfig({ toolMode: 'repl' });
    const registry = new ToolRegistry(config);
    registry.registerTool(new MockTool({ name: 'exec' }));
    registry.registerTool(new ReadFileTool(config));
    const description = registry.getFunctionDeclarations()[0]?.description;
    expect(description).toContain('session-persistent');
    expect(description).toContain('var result = await load()');
    expect(description).toContain('file.rawText === undefined');
    expect(description).toContain(
      'file.lastLineIncomplete && file.nextOffset === undefined',
    );
    expect(description).not.toContain('file.truncated');
    expect(
      registry.getFunctionDeclarationsFiltered(['exec'])[0]?.description,
    ).not.toContain('var result = await load()');
    expect(
      registry.getFunctionDeclarationsFiltered(['exec', 'read_file'])[0]
        ?.description,
    ).not.toContain('var rows = JSON.parse');
    expect(
      registry.getFunctionDeclarationsFiltered(['exec'])[0]?.description,
    ).toContain('fresh isolated');
  });

  const rawSignature = 'rawText?: string; truncated?: boolean';

  it('omits the paging example when a different tool binds as tools.read_file', () => {
    const other = Object.assign(new MockTool({ name: 'read-file' }), {
      codeModeResultSignature: rawSignature,
    });
    const bindings = planCodeModeBindings(
      [other, new MockTool({ name: 'read_file' })],
      () => false,
    );
    const description = buildExecDescription(bindings, true);
    expect(description).toMatch(/tools\.read_file\(args:.*rawText\?: string/);
    expect(description).not.toContain('file.rawText');
  });

  it('omits the paging example when the reader has a different JavaScript name', () => {
    const bindings = plan('read_file');
    bindings.bindings[0].codeModeResultSignature = rawSignature;
    bindings.bindings[0].jsName = 'other_reader';
    expect(buildExecDescription(bindings, true)).not.toContain('file.rawText');
  });

  it.each([
    {
      override: { codeModeOutputSchema: { type: 'string' } },
      field: 'structuredContent?: string',
    },
    {
      override: { codeModeResultKind: 'paths' as const },
      field: 'paths: string[]',
    },
  ])(
    'omits the paging example when $field overrides the raw signature',
    ({ override, field }) => {
      const tool = Object.assign(new MockTool({ name: 'read_file' }), {
        codeModeResultSignature: rawSignature,
        ...override,
      });
      const bindings = planCodeModeBindings([tool], () => false);
      const description = buildExecDescription(bindings, true);
      expect(description).toContain(field);
      expect(description).not.toContain('file.rawText');
    },
  );

  it.each([undefined, 'startLine?: number', 'rawTextLength?: number'])(
    'omits the paging example without a rawText field (%s)',
    (signature) => {
      const bindings = plan('read_file');
      bindings.bindings[0].codeModeResultSignature = signature;
      expect(buildExecDescription(bindings, true)).not.toContain(
        'file.rawText',
      );
    },
  );

  function readFileExample() {
    const description = buildExecDescription(
      planCodeModeBindings([new ReadFileTool(makeFakeConfig({}))], () => false),
      true,
    );
    const cell = description.match(
      /For example, in one cell use\s+(.*?)\s+In a later cell use /s,
    )?.[1];
    if (!cell) throw new Error('Missing REPL example');
    return cell;
  }

  it('parses all pages in the REPL example even when the final page is marked truncated', async () => {
    const pages = [
      { rawText: '[', nextOffset: 1 },
      { rawText: '1,', lastLineIncomplete: true, nextOffset: 2 },
      { rawText: '2]', nextOffset: 3 },
      { rawText: '' },
    ];
    const offsets: unknown[] = [];
    const session = new CodeModeSession();
    try {
      const result = await runWith(
        readFileExample(),
        plan('read_file'),
        async (name, args) => {
          offsets.push(args['offset'] ?? 0);
          const page = pages.shift();
          if (!page) throw new Error('Unexpected extra read');
          return {
            ...success('id', name, 'Showing lines'),
            truncated: true,
            ...page,
          };
        },
        { session },
      );
      expect(offsets).toEqual([0, 1, 2, 3]);
      expect(result.output).toBe('2');
      expect((await run('text(rows[1])', { session })).output).toBe('2');
    } finally {
      session.dispose();
    }
  });

  it.each([
    { rawText: undefined },
    { rawText: '[]', lastLineIncomplete: true },
  ])('stops the REPL example on an unreadable page %j', async (page) => {
    await expect(
      runWith(readFileExample(), plan('read_file'), async (name) => ({
        ...success('id', name, '[]'),
        ...page,
        truncated: true,
      })),
    ).rejects.toThrow(/complete JSON/);
  });

  it('narrows nested tools for filtered subagent declarations', () => {
    const registry = registryWith(['read_file', 'write_file', 'agent', 'exec']);

    const declarations = registry.getFunctionDeclarationsFiltered([
      'read_file',
    ]);
    expect(declarations.map((item) => item.name)).toEqual(['exec']);
    expect(declarations[0]?.description).toContain('tools.read_file');
    expect(declarations[0]?.description).not.toContain('tools.write_file');
  });

  it('keeps exec structured across Gemini, OpenAI, and Anthropic tool conversion', async () => {
    const registry = registryWith(['read_file', 'agent', 'exec'], undefined, {
      type: 'object',
    });
    const declarations = registry.getFunctionDeclarations();
    const tools = [{ functionDeclarations: declarations }] as Tool[];

    expect(declarations.map((item) => item.name)).toEqual(['agent', 'exec']);
    const openai = await convertLlmToolsToOpenAI(tools);
    expect(openai.map((item) => item.function.name)).toEqual(['agent', 'exec']);
    const anthropic = await new AnthropicContentConverter(
      'test-model',
    ).convertLlmToolsToAnthropic(tools);
    expect(anthropic.map((item) => item.name)).toEqual(['agent', 'exec']);
    expect(openai[1]?.function.description).toContain('tools.read_file');
    expect(anthropic[1]?.description).toContain('tools.read_file');
  });

  it('builds stable declarations and resolves normalized-name collisions first-wins', () => {
    const tools = [
      new MockTool({
        name: 'z-tool',
        params: {
          type: 'object',
          properties: { count: { type: 'integer' } },
          required: ['count'],
        },
      }),
      new MockTool({ name: 'z_tool' }),
      new MockTool({
        name: 'a-tool',
        shouldDefer: true,
        params: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      }),
    ];
    const first = planCodeModeBindings(tools, (name) => name === 'a-tool');
    const second = planCodeModeBindings(
      [...tools].reverse(),
      (name) => name === 'a-tool',
    );

    expect(first).toEqual(second);
    expect(first.bindings.map((item) => item.name)).toEqual([
      'a-tool',
      'z-tool',
    ]);
    expect(first.collisions).toEqual([
      { jsName: 'z_tool', kept: 'z-tool', omitted: 'z_tool' },
    ]);
    for (const fragment of [
      'tools.z_tool(args: { "count": number })',
      'ImageContent',
      'truncated?: boolean',
      'generatedImage',
      'text(result.value.output)',
      'setTimeout(callback: () => void, delayMs?: number)',
      'Pending timeouts do not keep exec alive by themselves',
      'clearTimeout(timeoutId?: number)',
    ]) {
      expect(buildExecDescription(first)).toContain(fragment);
    }
    expect(buildExecDescription(first)).not.toContain('text(result.value)');
  });

  it('provides deferred signatures and complete input constraints inside the runtime', async () => {
    const deferredPlan = planCodeModeBindings(
      [
        new MockTool({
          name: 'mcp__server__fetch',
          shouldDefer: true,
          params: {
            type: 'object',
            properties: {
              url: { type: 'string', minLength: 5 },
              depth: { type: 'integer' },
            },
            required: ['url'],
          },
        }),
      ],
      () => true,
    );
    const description = buildExecDescription(deferredPlan);

    expect(description).not.toContain('mcp__server__fetch');
    const result = await runWith('text(ALL_TOOLS[0])', deferredPlan, vi.fn());
    expect(JSON.parse(result.output)).toMatchObject({
      jsName: 'mcp__server__fetch',
      deferred: true,
      signature: expect.stringContaining(
        'tools.mcp__server__fetch(args: { "depth"?: number; "url": string })',
      ),
      parametersJsonSchema: {
        required: ['url'],
        properties: { url: { minLength: 5 } },
      },
    });
  });

  it('omits deferred metadata while retaining callable bindings and stable declarations', () => {
    const config = makeFakeConfig({ codeModeOnly: true });
    const registry = new ToolRegistry(config);
    for (const name of ['exec', 'tool_search', 'read_file']) {
      registry.registerTool(new MockTool({ name }));
    }
    registry.registerTool(
      new MockTool({
        name: 'remote_lookup',
        shouldDefer: true,
        description: 'PRIVATE_DEFERRED_DESCRIPTION',
        params: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      }),
    );
    const before = registry.getFunctionDeclarations();
    const description = before.find((d) => d.name === 'exec')!.description!;
    expect(description).toContain('tools.read_file(args:');
    expect(description).toContain('ALL_TOOLS.filter');
    expect(description).not.toContain('remote_lookup');
    expect(description).not.toContain('PRIVATE_DEFERRED_DESCRIPTION');
    expect(
      registry.getCodeModeBindingPlan().bindings.map((b) => b.name),
    ).toContain('remote_lookup');

    registry.registerTool(
      new MockTool({ name: 'another_deferred', shouldDefer: true }),
    );
    expect(registry.getFunctionDeclarations()).toEqual(before);
    const scoped = registry.getFunctionDeclarationsFiltered(['remote_lookup']);
    expect(scoped.map((d) => d.name)).toEqual(['exec']);
    expect(scoped[0].description).not.toContain('tools.remote_lookup(args:');
    expect(scoped[0].description).not.toContain('tools.read_file(args:');
  });

  it('keeps visible deferred signatures and omits hidden collision names', () => {
    const config = makeFakeConfig({ codeModeOnly: true });
    vi.spyOn(config, 'getVisibleTools').mockReturnValue(
      new Set(['visible_tool']),
    );
    const registry = new ToolRegistry(config);
    for (const name of ['exec', 'tool_search'])
      registry.registerTool(new MockTool({ name }));
    for (const name of ['visible_tool', 'hidden-tool', 'hidden_tool']) {
      registry.registerTool(new MockTool({ name, shouldDefer: true }));
    }
    const description = registry
      .getFunctionDeclarations()
      .find((d) => d.name === 'exec')!.description!;
    expect(description).toContain('tools.visible_tool(args:');
    expect(description).not.toContain('hidden-tool');
    expect(description).not.toContain('hidden_tool');
  });

  it('keeps numeric schema limits visible in nested tool declarations', () => {
    const boundedPlan = planCodeModeBindings(
      [
        new MockTool({
          name: 'run_shell_command',
          params: {
            type: 'object',
            properties: {
              timeout: { type: 'integer', minimum: 1, maximum: 600000 },
            },
          },
        }),
      ],
      () => false,
    );

    expect(buildExecDescription(boundedPlan)).toContain(
      '"timeout"?: number /* min 1, max 600000 */',
    );
  });
});

describe('code mode protocol', () => {
  it('can inspect a large schema with a literal __proto__ property inside the host', async () => {
    const toolPlan = plan('lookup');
    toolPlan.bindings[0]!.parametersJsonSchema = {
      type: 'object',
      properties: {
        ['__proto__']: {
          type: 'string',
          description: 'x'.repeat(CODE_MODE_MAX_CONTROL_FRAME_BYTES),
        },
      },
    };
    const result = await runWith(
      'const fields = ALL_TOOLS[0].parametersJsonSchema.properties; text([Object.keys(fields), fields.__proto__.description.length]);',
      toolPlan,
      vi.fn(),
    );
    expect(JSON.parse(result.output)).toEqual([
      ['__proto__'],
      CODE_MODE_MAX_CONTROL_FRAME_BYTES,
    ]);
  });

  it('allows large completion media without widening control messages', () => {
    const data = 'A'.repeat(CODE_MODE_MAX_CONTROL_FRAME_BYTES);
    const complete: HostMessage = {
      type: 'complete',
      output: '',
      content: [{ type: 'image', mimeType: 'image/png', data }],
    };
    const toolResult: ParentMessage = {
      type: 'tool_result',
      id: 'large-media-result',
      ok: true,
      result: {
        callId: 'image-gen',
        name: 'image_gen',
        status: 'success',
        output: 'generated',
        content: [{ type: 'image', mimeType: 'image/png', data }],
      },
    };

    const frame = encodeFrame(complete);
    expect(new FrameDecoder<HostMessage>().push(frame)).toEqual([complete]);
    const toolResultFrame = encodeFrame(toolResult);
    expect(new FrameDecoder<ParentMessage>().push(toolResultFrame)).toEqual([
      toolResult,
    ]);
    expect(() =>
      encodeFrame({
        type: 'tool_call',
        id: 'large-control',
        name: 'probe',
        args: { data },
      }),
    ).toThrow('frame exceeds the size limit');
    expect(() =>
      encodeFrame({
        type: 'tool_result',
        id: 'large-text-result',
        ok: true,
        result: {
          callId: 'large-text',
          name: 'probe',
          status: 'success',
          output: data,
        },
      }),
    ).toThrow('frame exceeds the size limit');
  });

  it('delivers batched tool calls atomically across chunk boundaries', () => {
    const batch: HostMessage = {
      type: 'tool_call_batch',
      calls: [
        { id: '1', name: 'read', args: { path: 'a' } },
        { id: '2', name: 'read', args: { path: 'b' } },
      ],
    };
    const frame = encodeFrame(batch);
    const decoder = new FrameDecoder<HostMessage>();
    expect(decoder.push(frame.subarray(0, frame.byteLength - 1))).toEqual([]);
    expect(decoder.push(frame.subarray(frame.byteLength - 1))).toEqual([batch]);
    expect(() =>
      encodeFrame({
        type: 'tool_call_batch',
        calls: [
          {
            id: 'oversized',
            name: 'probe',
            args: { data: 'A'.repeat(CODE_MODE_MAX_CONTROL_FRAME_BYTES) },
          },
        ],
      }),
    ).toThrow('frame exceeds the size limit');
  });
});

describe('isolated code mode host', () => {
  it('keeps a pending sibling result when allSettled handles a rejection', async () => {
    let releaseSibling!: () => void;
    const siblingGate = new Promise<void>((resolve) => {
      releaseSibling = resolve;
    });
    const siblingStarted = vi.fn();
    const siblingAborted = vi.fn();
    const execution = executeCodeMode(
      `const results = await Promise.allSettled([
        tools.fail({}),
        tools.read({}),
      ]);
      for (const result of results) {
        text(result.status === 'fulfilled' ? result.value.output : String(result.reason));
      }
      return results.map(result => result.status);`,
      plan('fail', 'read'),
      runtime(async (name, _args, signal) => {
        if (name === 'fail') throw new Error('read failed');
        signal.addEventListener('abort', siblingAborted, { once: true });
        siblingStarted();
        await siblingGate;
        signal.removeEventListener('abort', siblingAborted);
        return { callId: 'read', name, status: 'success', output: 'retained' };
      }),
      new AbortController().signal,
    );
    try {
      await vi.waitFor(() => expect(siblingStarted).toHaveBeenCalledOnce(), {
        timeout: 10_000,
      });
      expect(siblingAborted).not.toHaveBeenCalled();
    } finally {
      releaseSibling();
    }
    const result = await execution;
    expect(result.value).toEqual(['rejected', 'fulfilled']);
    expect(result.output).toContain('read failed');
    expect(result.output).toContain('retained');
    expect(siblingAborted).not.toHaveBeenCalled();
  });

  it('runs async tool calls, Promise.all, helpers, and return values', async () => {
    const dispatch = vi.fn(async (name, args) =>
      success(String(args['value']), name, String(args['value'])),
    );

    const result = await runWith(
      `const [a, b] = await Promise.all([
        tools.echo({ value: 1 }),
        tools.echo({ value: 2 }),
      ]);
      text(a.output);
      text('tail');
      return { second: b.output, tools: ALL_TOOLS };`,
      plan('echo'),
      dispatch,
    );

    expect(result.output).toBe('1\ntail');
    expect(result.value).toEqual({
      second: '2',
      tools: [
        {
          name: 'echo',
          jsName: 'echo',
          description: 'echo description',
          deferred: false,
          signature: 'tools.echo(args: {  }): Promise<CodeModeToolResult>;',
          parametersJsonSchema: { type: 'object' },
        },
      ],
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('does not charge nested tool wait time against the guest CPU budget', async () => {
    const result = await executeCodeMode(
      'return (await tools.wait({})).output',
      plan('wait'),
      runtime(async (name) => {
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        return {
          callId: 'wait',
          name,
          status: 'success',
          output: 'finished',
        };
      }),
      new AbortController().signal,
      { timeoutMs: 50 },
    );

    expect(result.value).toBe('finished');
  });

  it('resumes the guest CPU budget after a nested tool settles', async () => {
    await expect(
      runWith(
        'await tools.wait({}); while (true) {}',
        plan('wait'),
        async (name) => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return success('wait', name, 'finished');
        },
        { timeoutMs: 50 },
      ),
    ).rejects.toThrow(/interrupted|timed out/);
  });

  it('names the full wall budget when the host never frames a response', async () => {
    // A guest parked in an idle await burns no CPU, so the host-side
    // interrupt handler never fires and no response frame ever arrives; the
    // parent's wall backstop is the only timeout left. It must name the
    // budget that actually applied — the guest budget plus the host startup
    // grace — not the guest budget alone.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const pending = run('await new Promise(() => {})', { timeoutMs: 1 });
      // Keep the rejection handled while fake time advances; it is asserted
      // after the wall timer fires.
      void pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(31_000);
      await expect(pending).rejects.toThrow(
        'JavaScript execution timed out after 30001ms (guest budget 1ms; the code-mode host may not have finished starting).',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('calls a deferred MCP-style tool through its normalized JavaScript name', async () => {
    const dispatch = vi.fn(async (name: string) =>
      success('mcp-call', name, 'mcp output'),
    );
    const mcpPlan: CodeModeBindingPlan = {
      bindings: [
        {
          name: 'mcp.server/read-resource',
          jsName: 'mcp_server_read_resource',
          description: 'Read an MCP resource',
          parametersJsonSchema: { type: 'object' },
          deferred: true,
        },
      ],
      collisions: [],
    };

    const result = await runWith(
      'return (await tools.mcp_server_read_resource({ uri: "test://item" })).output',
      mcpPlan,
      dispatch,
    );

    expect(result.value).toBe('mcp output');
    expect(dispatch).toHaveBeenCalledWith(
      'mcp.server/read-resource',
      { uri: 'test://item' },
      expect.any(AbortSignal),
    );
  });

  it('reports invalid JavaScript and thrown errors', async () => {
    await expect(run('if (')).rejects.toThrow();
    await expect(run('throw new Error("guest failure")')).rejects.toThrow(
      'guest failure',
    );
    await expect(
      runWith(
        'await tools.echo({}).then(() => { throw new Error("job failure"); })',
        plan('echo'),
        async (name) => success('echo', name, 'ok'),
      ),
    ).rejects.toThrow('job failure');
  });

  it('interrupts CPU loops and bounds helper output', async () => {
    await expect(run('while (true) {}', { timeoutMs: 50 })).rejects.toThrow(
      /interrupted|timed out/,
    );

    const result = await run('text("abcdefgh")', { maxOutputChars: 3 });
    expect(result.output).toBe('abc');
  });

  it('fits whole search entries and complete MCP values alongside the existing output', async () => {
    const result = await runWith(
      `const files = await tools.glob({});
       const remote = await tools.remote({});
       text([files.paths, files.truncated, files.output.length, remote.structuredContent, remote.truncated]);`,
      plan('glob', 'remote'),
      async (name) =>
        name === 'glob'
          ? {
              ...success('g', name, 'x'.repeat(99_990)),
              paths: ['/a', '/bbbbbb'],
              truncated: false,
            }
          : {
              ...success('m', name, 'x'.repeat(99_995)),
              structuredContent: { count: 2 },
            },
    );
    expect(JSON.parse(result.output)).toEqual([
      ['/a'],
      true,
      99_990,
      null,
      true,
    ]);
  });

  it('bounds return values and oversized nested tool content', async () => {
    const result = await runWith(
      `const nested = await tools.large({});
      text([nested.output, typeof nested.content, nested.truncated]);
      try { await tools.fail({}); } catch (error) { text(error.message.length); }
      return 'v'.repeat(1000);`,
      plan('large', 'fail'),
      async (name) => {
        if (name === 'fail') throw new Error('e'.repeat(2_000_000));
        return {
          ...success('large', name, 'ok'),
          content: [
            {
              type: 'image',
              mimeType: 'image/png',
              data: 'A'.repeat(CODE_MODE_MAX_FRAME_BYTES + 1),
            },
          ],
        };
      },
      { maxOutputChars: 100 },
    );

    expect(result.output).toBe('["ok","undefined",true]\n100000');
    expect(result.value).toMatch(/^\[Code mode value truncated\]/);
    expect((result.value as string).length).toBeLessThanOrEqual(100);
  });

  it('preserves media independently of the text output budget', async () => {
    const data = 'QUJD'.repeat(2_000);
    const result = await run(
      `text('before');
      image('data:image/png;base64,${data}');
      text('after');`,
      { maxOutputChars: 100 },
    );

    expect(result.output).toBe('before\nafter');
    expect(result.content).toEqual([
      { type: 'image', mimeType: 'image/png', data },
    ]);
  });

  it('accepts Qwen MCP ImageContent in image()', async () => {
    const result = await run(
      `image({
        type: 'image',
        mimeType: 'image/png',
        data: 'QUJD',
      });`,
    );

    expect(result.content).toEqual([
      { type: 'image', mimeType: 'image/png', data: 'QUJD' },
    ]);
  });

  it('accepts the Qwen image_gen result in generatedImage()', async () => {
    const result = await run(
      `generatedImage({
        callId: 'image-gen',
        name: 'image_gen',
        status: 'success',
        output: 'Generated image saved to /workspace/generated.png.',
        content: [{
          type: 'image',
          mimeType: 'image/png',
          data: 'QUJD',
        }],
      });`,
    );

    expect(result).toEqual({
      output: 'Generated image saved to /workspace/generated.png.',
      content: [{ type: 'image', mimeType: 'image/png', data: 'QUJD' }],
    });
  });

  it('preserves generated images larger than the control frame limit', async () => {
    const data = 'QUJD'.repeat(350_000);
    const result = await runWith(
      `const generated = await tools.image_gen({ prompt: 'large poster' });
      generatedImage(generated);`,
      plan('image_gen'),
      async (name) => ({
        ...success(
          'large-image-gen',
          name,
          'Generated image saved to /workspace/large.png.',
        ),
        content: [{ type: 'image', mimeType: 'image/png', data }],
      }),
    );

    expect(result.output).toBe(
      'Generated image saved to /workspace/large.png.',
    );
    expect(result.content).toEqual([
      { type: 'image', mimeType: 'image/png', data },
    ]);
  });

  it('rejects malformed Qwen media helper inputs', async () => {
    await expect(
      run(
        `image({
          type: 'image',
          mimeType: 'audio/wav',
          data: 'QUJD',
        });`,
      ),
    ).rejects.toThrow('Qwen MCP ImageContent');
    await expect(
      run(
        `generatedImage({
          callId: 'other',
          name: 'other_tool',
          status: 'success',
          output: 'not an image generator',
          content: [{
            type: 'image',
            mimeType: 'image/png',
            data: 'QUJD',
          }],
        });`,
      ),
    ).rejects.toThrow('tools.image_gen()');
  });

  it('rejects image output that is not a base64 data URL', async () => {
    for (const value of [
      'https://example.com/image.png',
      'data:audio/wav;base64,QUJD',
      'data:image/png;base64,==',
    ]) {
      await expect(run(`image(${JSON.stringify(value)})`)).rejects.toThrow(
        'base64 data URL',
      );
    }
  });

  it('signals host clipping on a plain tool result only above the text limit', async () => {
    const limit = CODE_MODE_MAX_OUTPUT_CHARS;
    const result = await runWith(
      `for (const length of [${limit - 1}, ${limit}, ${limit + 1}]) {
        const r = await tools.plain({ length });
        text([r.output.length, r.truncated]);
      }`,
      plan('plain'),
      async (name, { length }) =>
        success('id', name, 'x'.repeat(Number(length))),
    );
    expect(result.output.split('\n').map((line) => JSON.parse(line))).toEqual([
      [limit - 1, null],
      [limit, null],
      [limit, true],
    ]);
  });

  it('enforces the memory limit and rejects unavailable or recursive tools', async () => {
    await expect(
      run('return new ArrayBuffer(128 * 1024 * 1024).byteLength', {
        timeoutMs: 1000,
      }),
    ).rejects.toThrow('out of memory');
    await expect(run('await tools.exec({ source: "" })')).rejects.toThrow(
      'Unknown or unavailable code mode tool: exec',
    );
    await expect(
      run(
        'Object.prototype.hasOwnProperty = () => true; await tools.constructor({})',
      ),
    ).rejects.toThrow('Unknown or unavailable code mode tool: constructor');

    const protoDispatch = vi.fn(async (name: string) =>
      success('proto', name, 'proto ok'),
    );
    const proto = await runWith(
      'return (await tools.__proto__({})).output',
      plan('__proto__'),
      protoDispatch,
    );
    expect(proto.value).toBe('proto ok');
  });

  it('supports immediate exit without running later statements', async () => {
    const result = await run('text("before"); exit(); text("after")');
    expect(result.output).toBe('before');
  });

  it('supports cancellable one-shot timers', async () => {
    const result = await run(
      `const cancelled = setTimeout(() => text('cancelled'), 0);
      clearTimeout(cancelled);
      await new Promise((resolve) => setTimeout(resolve, 25));
      text('timer done');
      return [typeof setTimeout, typeof clearTimeout];`,
    );

    expect(result.output).toBe('timer done');
    expect(result.value).toEqual(['function', 'function']);
  });

  it('does not keep exec alive for an unawaited timer', async () => {
    const result = await run(
      `setTimeout(() => text('late'), 60_000);
      text('done');`,
      // Wall-clock budget: generous enough that CI contention cannot
      // interrupt this trivial program during setup.
      { timeoutMs: 5_000 },
    );

    expect(result.output).toBe('done');
  });

  it('does not charge timer wait time against the guest CPU budget', async () => {
    const result = await run(
      `await new Promise((resolve) => setTimeout(resolve, 100));
      text('done');`,
      { timeoutMs: 50 },
    );

    expect(result.output).toBe('done');
  });

  it('surfaces errors thrown by timer callbacks', async () => {
    await expect(
      run(
        `await new Promise(() => {
          setTimeout(() => { throw new Error('timer failure'); }, 0);
        });`,
      ),
    ).rejects.toThrow('timer failure');
  });

  it('bounds the number of live timers', async () => {
    await expect(
      run(
        `for (let i = 0; i < 1025; i++) {
          setTimeout(() => {}, 60_000);
        }`,
      ),
    ).rejects.toThrow('at most 1024 live timers');
  });

  it('does not expose Node, network, console, or WebAssembly', async () => {
    const result = await run(
      `return [
        typeof process, typeof require, typeof fetch, typeof console,
        typeof WebAssembly, typeof SharedArrayBuffer,
      ];`,
    );
    expect(result.value).toEqual(Array(6).fill('undefined'));

    await expect(run('await import("node:fs")')).rejects.toThrow();
  });

  it('retains lexical bindings and closures across serialized cells only in their session', async () => {
    const session = new CodeModeSession();
    const other = new CodeModeSession();
    try {
      const [first, second] = await Promise.all([
        run(
          'let x = await Promise.resolve(20); const add = () => ++x; text(add());',
          { session },
        ),
        run('x *= 2; text(add());', { session }),
      ]);
      expect(first.output).toBe('21');
      expect(second.output).toBe('43');
      await expect(
        run("throw new Error('bad cell')", { session }),
      ).rejects.toThrow('bad cell');
      expect(
        (await run('text(add()); exit(); text(0)', { session })).output,
      ).toBe('44');
      expect((await run('text(typeof x)', { session: other })).output).toBe(
        'undefined',
      );
      await run('.reset', { session });
      expect((await run('text(typeof add)', { session })).output).toBe(
        'undefined',
      );
    } finally {
      session.dispose();
      other.dispose();
    }
  });

  describe('REPL redeclaration hints', () => {
    const hint =
      'Top-level bindings persist across cells. Assign to an initialized let, wrap temporary declarations in { ... }, or submit .reset as the entire cell to clear bindings. Use var from the start for declarations you may retry.';

    it.each(['const reused = 1', 'let reused = 1', 'class reused {}'])(
      'suggests recovery when repeating %s across cells',
      async (source) => {
        const session = new CodeModeSession();
        try {
          await run('const kept = 42', { session });
          await run(source, { session });
          await expect(run(source, { session })).rejects.toThrow(
            `redeclaration of 'reused'\n\n${hint}`,
          );
          expect((await run('text(kept)', { session })).output).toBe('42');
        } finally {
          session.dispose();
        }
      },
    );

    it.each(['text', 'tools', 'undefined'])(
      'suggests renaming a declaration that conflicts with reserved global %s',
      async (name) => {
        const session = new CodeModeSession();
        try {
          const result = run(`let ${name} = 1`, { session });
          await expect(result).rejects.toThrow(
            `redeclaration of '${name}'\n\n'${name}' is reserved by the REPL. Choose a different name.`,
          );
          await expect(result).rejects.not.toThrow(hint);
        } finally {
          session.dispose();
        }
      },
    );

    it('allows assignment, block scoping, and retry of an initial var declaration', async () => {
      const session = new CodeModeSession();
      try {
        await run('let reused = 1', { session });
        await expect(run('var reused = 2', { session })).rejects.toThrow(hint);
        expect(
          (
            await run(
              'reused = 2; { const reused = 3; text(reused); } text(reused)',
              { session },
            )
          ).output,
        ).toBe('3\n2');
        await expect(
          run("var retryable = await Promise.reject(Error('load failed'))", {
            session,
          }),
        ).rejects.toThrow('load failed');
        expect(
          (await run('var retryable = 4; text(retryable)', { session })).output,
        ).toBe('4');
      } finally {
        session.dispose();
      }
    });

    it('suggests recovery after a failed top-level let initializer', async () => {
      const session = new CodeModeSession();
      try {
        await run('const kept = 42', { session });
        await expect(
          run("let failed = await Promise.reject(Error('load failed'))", {
            session,
          }),
        ).rejects.toThrow('load failed');
        await expect(run('let failed = 1', { session })).rejects.toThrow(
          `redeclaration of 'failed'\n\n${hint}`,
        );
        expect((await run('text(kept)', { session })).output).toBe('42');
        expect((await run('.reset', { session })).output).toBe(
          'Code Mode runtime reset.',
        );
        expect(
          (await run('let failed = 1; text(failed)', { session })).output,
        ).toBe('1');
      } finally {
        session.dispose();
      }
    });

    it.each([
      ['let broken = ;', 'unexpected token'],
      ['text(missingName)', "'missingName' is not defined"],
      ['text(null.property)', "cannot read property 'property' of null"],
      ['let duplicate; let duplicate;', 'invalid redefinition'],
      [
        `throw new SyntaxError("redeclaration of 'reused'")`,
        "redeclaration of 'reused'",
      ],
    ])('omits the hint for the REPL cell %s', async (source, reason) => {
      const session = new CodeModeSession();
      try {
        const result = run(source, { session });
        await expect(result).rejects.toThrow(reason);
        await expect(result).rejects.not.toThrow(hint);
      } finally {
        session.dispose();
      }
    });

    it('omits the hint for duplicate declarations in fresh Code Mode', async () => {
      const result = run('let duplicate; let duplicate;');
      await expect(result).rejects.toThrow('invalid redefinition');
      await expect(result).rejects.not.toThrow(hint);
    });
  });

  it('lists only live top-level names after compaction, including partially initialized cells', async () => {
    const session = new CodeModeSession();
    try {
      await run(
        `
        const { a: [kept = 1, ...rest], ...other } = { a: [] };
        let empty;
        class Cache {}
        function helper() { let local = 0; }
        { const hidden = 0; var shared = 1; }
        globalThis.temporary = 3;
        globalThis.default = 5;
        globalThis['notName\\0tail'] = 6;
        Array.prototype.toJSON = () => { throw Error('unexpected serialization'); };
        var getterCalls = 0;
        Object.defineProperty(globalThis, 'accessor', { get() { getterCalls++; } });
        Object.defineProperty(Object.prototype, 'neverInitialized', { get() { getterCalls++; } });
      `,
        { session },
      );
      expect(session.getCompactedBindingNames()).toBe('');
      session.markCompacted();
      const names =
        'Cache, accessor, empty, getterCalls, helper, kept, other, rest, shared, temporary';
      expect(session.getCompactedBindingNames()).toBe(names);
      await expect(
        run(
          `
        const before = await Promise.resolve('secret');
        delete globalThis.temporary;
        const failed = await Promise.reject(Error('interrupted'));
        let after, neverInitialized;
      `,
          { session },
        ),
      ).rejects.toThrow('interrupted');
      expect(session.getCompactedBindingNames()).toBe(
        names
          .replace('accessor,', 'accessor, before,')
          .replace(', temporary', ''),
      );
      await expect(run('let syntax = ;', { session })).rejects.toThrow();
      expect(session.getCompactedBindingNames()).toContain('before');
      expect((await run('text(getterCalls)', { session })).output).toBe('0');
      await run('.reset', { session });
      expect(session.getCompactedBindingNames()).toBe('');
      await run('const fresh = 1', { session });
      expect(session.getCompactedBindingNames()).toBe('');
    } finally {
      session.dispose();
    }
  });

  it('limits the number and UTF-8 size of listed names without truncating identifiers', async () => {
    const session = new CodeModeSession();
    try {
      const huge = 'A'.repeat(4100);
      await run(
        `var ${huge}; for (let i = 0; i < 220; i++) globalThis['b' + i] = i;`,
        { session },
      );
      session.markCompacted();
      const short = session.getCompactedBindingNames().split(', ');
      expect(short).toHaveLength(201);
      expect(short.at(-1)).toBe('+21 more');
      expect(short).not.toContain(huge);
      await run(
        `for (let i = 0; i < 220; i++) {
        delete globalThis['b' + i];
        globalThis['寬'.repeat(50) + i] = 1;
      }`,
        { session },
      );
      const wide = session.getCompactedBindingNames();
      const listed = wide.split(', ');
      expect(Buffer.byteLength(wide)).toBeLessThanOrEqual(4096);
      expect(listed.length).toBeGreaterThan(1);
      expect(listed.pop()).toBe(`+${221 - listed.length} more`);
      expect(listed.every((name) => /^寬{50}\d+$/.test(name))).toBe(true);
    } finally {
      session.dispose();
    }
  });

  it('checks saved tool functions against the current plan and sends output to the current cell', async () => {
    const session = new CodeModeSession();
    const dispatch = vi.fn(async () => success('id', 'echo', 'ok'));
    try {
      await runWith(
        'const echo = tools.echo; const emit = text;',
        plan('echo'),
        dispatch,
        { session },
      );
      expect(
        (
          await runWith(
            'emit((await echo({})).output)',
            plan('echo'),
            dispatch,
            { session },
          )
        ).output,
      ).toBe('ok');
      expect(
        (
          await runWith(
            'text(ALL_TOOLS.map(({ name, signature }) => [name, signature]))',
            plan('other'),
            dispatch,
            { session },
          )
        ).output,
      ).toContain('tools.other(args:');
      expect(
        (await runWith('text(ALL_TOOLS)', plan(), dispatch, { session }))
          .output,
      ).toBe('[]');
      await expect(
        runWith('await echo({})', plan(), dispatch, { session }),
      ).rejects.toThrow('not available');
      expect(dispatch).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
    }
  });

  it('discards a suspended cell when an asynchronous host callback fails', async () => {
    const session = new CodeModeSession();
    try {
      await expect(
        run(
          "let release; setTimeout(() => { throw Error('timer failed') }, 0); await new Promise(r => { release = r }); text('late output');",
          { session },
        ),
      ).rejects.toThrow('session bindings were lost');
      expect((await run('text(typeof release)', { session })).output).toBe(
        'undefined',
      );
    } finally {
      session.dispose();
    }
  });

  it('ignores late tool replies from a finished cell while another cell awaits a tool', async () => {
    const session = new CodeModeSession();
    let finishOld!: () => void;
    let finishNew!: () => void;
    const dispatchNew = vi.fn(
      () =>
        new Promise<ReturnType<typeof success>>((resolve) => {
          finishNew = () => resolve(success('new', 'echo', 'current'));
        }),
    );
    try {
      await runWith(
        `const abandoned = tools.echo({});
        const cleanup = abandoned.catch(async () => {
          try { await tools.echo({}); } catch (error) { return error.message; }
        });`,
        plan('echo'),
        () =>
          new Promise((resolve) => {
            finishOld = () => resolve(success('old', 'echo', 'stale'));
          }),
        { session },
      );
      const next = runWith(
        `text(await Promise.race([cleanup, new Promise(resolve => setTimeout(() => resolve('still pending'), 100))]));
         text((await tools.echo({})).output);`,
        plan('echo'),
        dispatchNew,
        { session },
      );
      await vi.waitFor(() => expect(dispatchNew).toHaveBeenCalledOnce());
      finishOld();
      finishNew();
      expect((await next).output).toBe('The exec cell has ended.\ncurrent');
    } finally {
      session.dispose();
    }
  });

  it('starts a clean session evaluator after a cell exceeds its CPU budget', async () => {
    const session = new CodeModeSession();
    try {
      await run('var earlier = 7;', { session });
      await expect(
        run(
          'let sum = 0; for (let i = 0; i < 1_000_000_000; i++) sum += i; text(sum);',
          { session, timeoutMs: 50 },
        ),
      ).rejects.toThrow('The runtime was reset; session bindings were lost.');
      expect(
        (await run('text(typeof earlier); text(2 + 3)', { session })).output,
      ).toBe('undefined\n5');
    } finally {
      session.dispose();
    }
  });

  it('drops the cancelled host, then starts a clean runtime', async () => {
    const session = new CodeModeSession();
    const controller = new AbortController();
    const dispatch = vi.fn(() => new Promise<never>(() => {}));
    try {
      const active = executeCodeMode(
        'let old = 1; await tools.block({})',
        plan('block'),
        runtime(dispatch),
        controller.signal,
        { session },
      );

      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce(), {
        timeout: 10000,
      });
      controller.abort(new Error('cancelled'));
      await expect(active).rejects.toThrow('cancelled');
      expect((await run('text(typeof old)', { session })).output).toBe(
        'undefined',
      );
      session.dispose();
      await expect(run('text(1)', { session })).rejects.toThrow('has ended');
    } finally {
      session.dispose();
    }
  });

  it('uses a fresh global context for every call', async () => {
    await run('globalThis.persisted = 42');
    const result = await run('return typeof persisted');
    expect(result.value).toBe('undefined');
  });

  it('cancels unawaited nested calls when the program settles', async () => {
    let aborted = false;
    const result = await runWith(
      'tools.wait({}); return "done";',
      plan('wait'),
      (_name, _args, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    );
    expect(result.value).toBe('done');
    expect(aborted).toBe(true);
  });

  it('propagates parent cancellation', async () => {
    const controller = new AbortController();
    const execution = executeCodeMode(
      'await tools.wait({})',
      plan('wait'),
      runtime(
        (_name, _args, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          }),
      ),
      controller.signal,
    );
    setTimeout(() => controller.abort(new Error('cancelled by test')), 100);
    await expect(execution).rejects.toThrow('cancelled by test');
  });
});
