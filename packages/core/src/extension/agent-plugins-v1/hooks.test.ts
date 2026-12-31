/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookSystem } from '../../hooks/hookSystem.js';
import {
  HookEventName,
  HookType,
  PermissionMode,
  PreToolUseHookOutput,
  SessionStartSource,
  type HookDefinition,
} from '../../hooks/types.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { loadAgentPluginHooks } from './hooks.js';
import { ExtensionStore } from '../extension-store.js';
import { portableGrant, portableResult } from './hook-protocol.js';

const schema = 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json';
const command = (output: object, exit = 0) => ({
  command: 'node',
  args: [
    './handler.cjs',
    '${PLUGIN_DATA}',
    '${PLUGIN_ROOT}',
    '$HOME * ${QWEN_PROJECT_DIR}',
    JSON.stringify(output),
    String(exit),
  ],
});

describe('Agent Plugins 1.1 hooks', () => {
  let workspace: string;
  let root: string;
  let data: string;

  beforeEach(() => {
    workspace = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'portable hooks ')),
    );
    root = path.join(workspace, 'plugin');
    data = path.join(workspace, 'state');
    fs.mkdirSync(root);
    fs.writeFileSync(
      path.join(root, 'handler.cjs'),
      `
      const fs = require('node:fs');
      const [data, root, literal, output, status] = process.argv.slice(2);
      const input = JSON.parse(fs.readFileSync(0, 'utf8'));
      if (root !== process.env.PLUGIN_ROOT || data !== process.env.PLUGIN_DATA ||
          fs.realpathSync(process.cwd()) !== root || literal !== '$HOME * \${QWEN_PROJECT_DIR}') process.exit(8);
      fs.appendFileSync(data + '/events', JSON.stringify(input) + '\\n');
      process.stdout.write(output);
      process.exitCode = Number(status);
    `,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  function load(hooks: object, extra = {}) {
    fs.writeFileSync(
      path.join(root, 'hooks.json'),
      JSON.stringify({ $schema: schema, hooks, ...extra }),
    );
    return loadAgentPluginHooks(root, data, 'example');
  }

  function events() {
    return fs
      .readFileSync(path.join(data, 'events'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  async function setup(
    hooks: object,
    native?: Partial<Record<HookEventName, HookDefinition[]>>,
  ) {
    const config = makeFakeConfig({
      targetDir: workspace,
      cwd: workspace,
      userHooks: native,
    });
    vi.spyOn(config, 'getExtensions').mockReturnValue([
      {
        name: 'example',
        id: 'example',
        path: root,
        version: '1',
        isActive: true,
        contextFiles: [],
        config: { name: 'example', version: '1' },
        hooks: load(hooks),
      },
    ]);
    const system = new HookSystem(config);
    await system.initialize({ skipFileWatching: true });
    return system;
  }

  it.skipIf(process.platform === 'win32')(
    'runs a hook with private writable data outside a read-only store',
    async () => {
      const storeDir = path.join(workspace, 'store');
      const runtime = path.join(workspace, 'runtime');
      fs.mkdirSync(storeDir, { mode: 0o555 });
      vi.stubEnv('QWEN_CODE_IMMUTABLE_EXTENSION_STORE', '1');
      vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
      try {
        data = new ExtensionStore({ storeDir }).agentPluginDataRoot(
          'a'.repeat(64),
        );
        const system = await setup({
          UserPromptSubmit: [command({ additional_context: 'ready' })],
        });
        await system.fireUserPromptSubmitEvent('request');
        expect(events()).toHaveLength(1);
        expect(data.startsWith(runtime + path.sep)).toBe(true);
        expect(fs.readdirSync(storeDir)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        fs.chmodSync(storeDir, 0o700);
      }
    },
  );

  it('isolates bad files, events and handlers before creating any state', () => {
    const valid = command({ additional_context: 'ok' });
    expect(load({ Stop: [valid] }, { $schema: '1.0.0' })).toBeUndefined();
    expect(load({ Stop: [valid] }, { extra: true })).toBeUndefined();
    const hooks = load({
      Unknown: [valid],
      Stop: [],
      PreToolUse: 'invalid',
      SessionStart: [
        null,
        { command: '../outside' },
        { command: 'node script.js' },
        { command: 'node', extensions: { 'org.example': false } },
        { ...valid, args: [false] },
        { ...valid, extra: 1 },
        valid,
      ],
    });
    expect(Object.keys(hooks!)).toEqual(['SessionStart']);
    expect(hooks!.SessionStart![0].hooks).toHaveLength(1);
    expect(fs.existsSync(data)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'checks containment at discovery and again at launch',
    async () => {
      const outside = path.join(workspace, 'outside');
      fs.writeFileSync(outside, '#!/bin/sh\necho bad > marker\n', {
        mode: 0o755,
      });
      const inside = path.join(root, 'run');
      fs.symlinkSync(outside, inside);
      const hooks = { Stop: [{ command: './run' }] };
      expect(load(hooks)).toBeUndefined();
      fs.unlinkSync(inside);
      fs.writeFileSync(inside, '#!/bin/sh\n', { mode: 0o755 });
      const system = await setup(hooks);
      expect(system.hasHooksForEvent('Stop')).toBe(true);
      fs.unlinkSync(inside);
      fs.symlinkSync(outside, inside);
      expect((await system.fireStopEvent()).errors).toHaveLength(1);
      expect(fs.existsSync(path.join(root, 'marker'))).toBe(false);
      const file = path.join(root, 'hooks.json');
      fs.renameSync(file, outside);
      fs.symlinkSync(outside, file);
      expect(loadAgentPluginHooks(root, data, 'example')).toBeUndefined();
    },
  );

  it('runs only at a new session boundary and sends only the common fields', async () => {
    const system = await setup({
      SessionStart: [command({ additional_context: 'hello' })],
    });
    const start = (source: SessionStartSource) =>
      system.fireSessionStartEvent(source, 'model');
    await start(SessionStartSource.Resume);
    await start(SessionStartSource.Compact);
    expect(fs.existsSync(data)).toBe(false);
    expect(
      (await start(SessionStartSource.Startup))?.getAdditionalContext(),
    ).toBe('hello');
    await start(SessionStartSource.Startup);
    expect(events()).toEqual([
      {
        session_id: expect.any(String),
        hook_event_name: 'SessionStart',
        cwd: workspace,
      },
    ]);
  });

  it('isolates duplicate handlers from sequential native and sibling context', async () => {
    const portable = command({ additional_context: 'portable' });
    const system = await setup(
      { UserPromptSubmit: [portable, portable] },
      {
        UserPromptSubmit: [
          {
            sequential: true,
            hooks: [
              {
                type: HookType.Function,
                errorMessage: 'native',
                callback: async () => ({
                  hookSpecificOutput: { additionalContext: 'native' },
                }),
              },
            ],
          },
        ],
      },
    );
    const result = await system.fireUserPromptSubmitEvent('request');
    expect(result?.getAdditionalContext()).toBe('native\nportable\nportable');
    expect(events().map((event) => event['prompt'])).toEqual([
      'request',
      'request',
    ]);
    const subagent = await system
      .getEventHandler()
      .firePortableSubagentPrompt('direct', new AbortController().signal);
    expect(subagent?.getAdditionalContext()).toBe('portable\nportable');
    expect(
      events()
        .slice(2)
        .map((event) => event['prompt']),
    ).toEqual(['direct', 'direct']);
  });

  it.each(['ask', 'deny'] as const)(
    'preserves native %s when a portable command approves',
    async (decision) => {
      const decisions: Array<'ask' | 'deny'> = ['ask'];
      if (decision === 'deny') decisions.push('deny');
      const system = await setup(
        { PreToolUse: [command({ decision: 'allow' })] },
        {
          PreToolUse: [
            {
              hooks: decisions.map((result) => ({
                type: HookType.Function as const,
                name: result,
                errorMessage: result,
                callback: async () => ({ decision: result }),
              })),
            },
          ],
        },
      );
      const result = await system.firePreToolUseEvent(
        'sample',
        {},
        'id',
        PermissionMode.Default,
      );
      expect(new PreToolUseHookOutput(result).getPermissionDecision()).toBe(
        decision,
      );
    },
  );

  it('checks the native replacement, keeps deny over allow, and ignores failed exits', async () => {
    const system = await setup(
      {
        PreToolUse: [
          command({ decision: 'allow' }),
          command({ decision: 'deny', reason: 'blocked' }),
          command({ decision: 'deny', reason: 'failed' }, 2),
        ],
      },
      {
        PreToolUse: [
          {
            hooks: [
              {
                type: HookType.Function,
                errorMessage: 'native',
                callback: async () => ({
                  hookSpecificOutput: { updatedInput: { value: 2 } },
                }),
              },
            ],
          },
        ],
      },
    );
    expect(system.hasHooksMatchingTool('PreToolUse', 'sample')).toBe(true);
    const result = await system.firePreToolUseEvent(
      'sample',
      { value: 1 },
      'id',
      PermissionMode.Default,
    );
    expect(result?.hookSpecificOutput).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: 'blocked',
      updatedInput: { value: 2 },
    });
    expect(events()).toEqual(
      Array(3).fill({
        session_id: expect.any(String),
        cwd: workspace,
        hook_event_name: 'PreToolUse',
        tool_use_id: 'id',
        tool_name: 'sample',
        tool_input: { value: 2 },
      }),
    );
  });

  it('reports completed failures as post events and ignores interruptions', async () => {
    const system = await setup({
      PostToolUse: [command({ additional_context: 'retry once' })],
    });
    const fail = (interrupt: boolean) =>
      system.firePostToolUseFailureEvent(
        'call',
        'example',
        {},
        'failed',
        interrupt,
      );
    await fail(true);
    expect((await fail(false))?.getAdditionalContext()).toBe('retry once');
    expect(events()).toEqual([
      {
        session_id: expect.any(String),
        cwd: workspace,
        hook_event_name: 'PostToolUse',
        tool_use_id: 'call',
        tool_name: 'example',
        tool_input: {},
        tool_result: { error: 'failed' },
      },
    ]);
  });

  it('combines continuation reasons without accepting native stop output', async () => {
    const system = await setup({
      Stop: [
        command({ decision: 'continue', reason: 'one' }),
        command({ decision: 'continue', reason: 'two' }),
        command({ decision: 'block', reason: 'invalid' }),
      ],
    });
    const result = await system.fireStopEvent(true);
    expect(result.finalOutput?.reason).toBe('one\ntwo');
    expect(result.errors).toHaveLength(1);
    expect(events().every((e) => e['continuation_active'] === true)).toBe(true);
  });

  it('accepts only strict successful event results', () => {
    const parse = (text: string) =>
      portableResult(
        { type: HookType.Command, command: 'node' },
        HookEventName.PreToolUse,
        0,
        1,
        [Buffer.from(text)],
      );
    expect(parse(' \n').output).toEqual({});
    expect(
      parse('{"decision":"allow"}').output?.hookSpecificOutput,
    ).toHaveProperty('hookEventName');
    expect(
      portableGrant in
        parse('{"decision":"allow"}').output!.hookSpecificOutput!,
    ).toBe(true);
    for (const text of [
      '{}',
      'null',
      '[]',
      'two lines\n{}',
      '{"decision":"deny","reason":""}',
      '{"decision":"allow","extra":true}',
      '{"additional_context":"text"}',
    ]) {
      expect(parse(text).output).toBeUndefined();
    }
  });
});
