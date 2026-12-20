/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { MockTool } from '../test-utils/mock-tool.js';
import {
  DEFERRED_TOOL_CALL_REFUSAL_PREFIX,
  resolveDeferredToolCall,
} from './tool-call.js';
import { ToolErrorType } from './tool-error.js';
import { ToolNames } from './tool-names.js';
import { ToolRegistry } from './tool-registry.js';
import { ToolSearchTool } from './tool-search.js';
import {
  describeTurnedOffTools,
  findTurnedOffTools,
} from './turned-off-tools.js';

// The deny rules a headless run adds in the default and auto approval modes.
const HEADLESS_DENY = [
  ToolNames.SHELL,
  ToolNames.MONITOR,
  ToolNames.EDIT,
  ToolNames.WRITE_FILE,
];

function configDenying(deny: string[]): Config {
  const config = new Config({
    cwd: '/tmp',
    targetDir: '/tmp',
    debugMode: false,
    model: 'test-model',
    permissions: { deny },
  });
  const permissionManager = new PermissionManager(config);
  permissionManager.initialize();
  vi.spyOn(config, 'getPermissionManager').mockReturnValue(permissionManager);
  return config;
}

describe('findTurnedOffTools', () => {
  it('names the requested tools and every other tool the deny rules turn off', async () => {
    expect(
      await findTurnedOffTools(
        configDenying(HEADLESS_DENY),
        [],
        ['write_file', 'edit'],
      ),
    ).toEqual({
      requested: ['write_file', 'edit'],
      matchedNames: new Set(['write_file', 'edit']),
      others: ['run_shell_command', 'monitor', 'notebook_edit'],
    });
  });

  it('resolves aliases and other spellings of a tool case-insensitively', async () => {
    const turnedOff = await findTurnedOffTools(
      configDenying(HEADLESS_DENY),
      [],
      ['Bash', 'shell', 'replace', 'Write'],
    );

    expect(turnedOff?.requested).toEqual([
      'run_shell_command',
      'edit',
      'write_file',
    ]);
    expect(turnedOff?.matchedNames).toEqual(
      new Set(['Bash', 'shell', 'replace', 'Write']),
    );
  });

  it('ignores registered tools, enabled tools and names that are not built-in tools', async () => {
    expect(
      await findTurnedOffTools(
        configDenying(HEADLESS_DENY),
        ['edit'],
        ['edit', 'read_file', 'edit_file', 'file'],
      ),
    ).toBeUndefined();
  });

  it('finds nothing without a permission manager', async () => {
    expect(
      await findTurnedOffTools(
        { getPermissionManager: () => null },
        [],
        ['edit'],
      ),
    ).toBeUndefined();
  });
});

describe('describeTurnedOffTools', () => {
  it('says the tools are turned off and that searching or calling again will not help', () => {
    expect(
      describeTurnedOffTools({
        requested: ['write_file', 'edit'],
        matchedNames: new Set(),
        others: ['run_shell_command', 'monitor', 'notebook_edit'],
      }),
    ).toBe(
      'Turned off in this session: write_file, edit (also turned off: run_shell_command, monitor, notebook_edit). Turned-off tools cannot be found or called here, so searching for them or calling them again will not help. If your task needs any of them, tell the user what you could not do.',
    );
  });

  it('lists at most eight other tools', () => {
    const others = Array.from({ length: 10 }, (_, i) => `tool_${i + 1}`);

    expect(
      describeTurnedOffTools({
        requested: ['edit'],
        matchedNames: new Set(),
        others,
      }),
    ).toContain(
      '(also turned off: tool_1, tool_2, tool_3, tool_4, tool_5, tool_6, tool_7, tool_8 and 2 more).',
    );
  });

  it('leaves out the list of other tools when none is turned off', () => {
    expect(
      describeTurnedOffTools({
        requested: ['edit'],
        matchedNames: new Set(),
        others: [],
      }),
    ).toMatch(/^Turned off in this session: edit\. Turned-off tools/);
  });
});

describe('tool_search and tool_call on a turned-off tool', () => {
  const turnedOff = (requested: string, others: string) =>
    `Turned off in this session: ${requested} (also turned off: ${others}). Turned-off tools cannot be found or called here, so searching for them or calling them again will not help. If your task needs any of them, tell the user what you could not do.`;
  let config: Config;
  let registry: ToolRegistry;

  beforeEach(() => {
    config = configDenying(HEADLESS_DENY);
    registry = new ToolRegistry(config);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    registry.registerTool(new ToolSearchTool(config));
    registry.registerTool(new MockTool({ name: ToolNames.TOOL_CALL }));
  });

  const search = async (query: string) => {
    const result = await new ToolSearchTool(config)
      .build({ query })
      .execute(new AbortController().signal);
    return { ...result, content: String(result.llmContent) };
  };

  it('select: reports a turned-off tool as turned off and an unknown name as not found', async () => {
    const result = await search('select:write_file,edit,no_such_tool');

    expect(result.content).toBe(
      `Not found: no_such_tool\n\n${turnedOff('write_file, edit', 'run_shell_command, monitor, notebook_edit')}`,
    );
    expect(result.returnDisplay).toBe('1 missing, 2 turned off');
    expect(result.error).toBeUndefined();
  });

  it('keyword search adds the text after the schemas it found', async () => {
    registry.registerTool(
      new MockTool({
        name: 'cron_create',
        description: 'schedules recurring jobs',
        shouldDefer: true,
      }),
    );

    const { content } = await search('edit cron schedule');

    expect(content).toMatch(/^<functions>\n<function>\{"name":"cron_create"/);
    expect(content).toContain(
      `</functions>\n\n${turnedOff('edit', 'write_file, run_shell_command, monitor, notebook_edit')}`,
    );
  });

  it('keyword search that finds nothing says why instead of suggesting broader keywords', async () => {
    const { content } = await search('write_file edit');

    expect(content).toBe(
      `No tools found matching 'write_file edit'. ${turnedOff('write_file, edit', 'run_shell_command, monitor, notebook_edit')}`,
    );
  });

  it('keyword search with no turned-off term keeps suggesting broader keywords', async () => {
    const { content } = await search('zzzzzz');

    expect(content).toBe(
      "No tools found matching 'zzzzzz'. Try broader keywords or use `select:ToolName`.",
    );
  });

  it('tool_call says a turned-off tool is turned off, and an unknown one is not registered', async () => {
    const call = (name: string) =>
      resolveDeferredToolCall(registry, { name, arguments: {} });

    expect(await call('write_file')).toEqual({
      error: expect.objectContaining({
        message: `${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${turnedOff('write_file', 'edit, run_shell_command, monitor, notebook_edit')}`,
      }),
      errorType: ToolErrorType.TOOL_NOT_REGISTERED,
    });
    expect(await call('no_such_tool')).toMatchObject({
      error: expect.objectContaining({
        message: expect.stringContaining(
          'Deferred tool "no_such_tool" is not registered in this session.',
        ),
      }),
      errorType: ToolErrorType.TOOL_NOT_REGISTERED,
    });
  });
});
