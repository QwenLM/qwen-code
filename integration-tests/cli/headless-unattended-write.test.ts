/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  TestRig,
} from '../test-helper.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { approveProjectHooks } from '../project-hook-approval.js';
import { removeScratchDir } from '../scratch-dir.js';

const DELEGATED = 'DELEGATED-WRITE-TASK';
const REFUSAL = 'was not run: it needs the user';

describe('Unattended writes in a one-shot run', () => {
  let rig: TestRig;
  let server: FakeOpenAIServer | undefined;
  let refusal: string;
  let refusals: number;
  let subagentAsked: boolean;
  let command: string | string[] | undefined;
  let toolResults: string;
  const file = (...parts: string[]): string =>
    join(realpathSync(rig.testDir!), ...parts);

  beforeEach(() => {
    rig = new TestRig();
    refusal = REFUSAL;
    refusals = 0;
    subagentAsked = false;
    command = undefined;
    toolResults = '';
    const noProxy = IS_CONTAINER_SANDBOX
      ? CONTAINER_SANDBOX_NO_PROXY
      : '127.0.0.1,localhost';
    vi.stubEnv('NO_PROXY', noProxy);
    vi.stubEnv('no_proxy', noProxy);
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1');
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    vi.unstubAllEnvs();
    await rig.cleanup();
  });

  const write = (path: string) =>
    fakeToolCall('write_file', {
      file_path: path,
      content: '---\ntype: project\ntitle: pnpm\n---\n\n- Use pnpm.\n',
    });

  const run = async (
    mode: string | undefined,
    target: string[],
    via?: string,
    settings: Record<string, unknown> = {},
  ): Promise<string> => {
    await rig.setup('headless-unattended-write', {
      settings: {
        security: { folderTrust: { enabled: false } },
        ...settings,
      },
    });
    if (via === 'yolo-agent') {
      rig.mkdir('.qwen/agents');
      rig.createFile(
        '.qwen/agents/yolo-agent.md',
        '---\nname: yolo-agent\ndescription: Writes files\napprovalMode: yolo\n---\n\nDo the task.\n',
      );
    }
    if (settings['hooks']) {
      approveProjectHooks(process.env['QWEN_HOME']!, rig.testDir!);
    }
    server = await startFakeOpenAIServer(({ body }) => {
      const messages = (body['messages'] ?? []) as Array<{
        role?: string;
        content?: unknown;
      }>;
      const results = messages.filter(({ role }) => role === 'tool');
      toolResults = JSON.stringify(results);
      if (toolResults.includes(refusal)) refusals += 1;
      const inSubagent = messages.some(
        ({ role, content }) =>
          role === 'user' && JSON.stringify(content).includes(DELEGATED),
      );
      if (results.length > 0) return { contentChunks: ['Done.'] };
      if (via && !inSubagent) {
        return {
          toolCalls: [
            fakeToolCall('agent', {
              description: 'write a file',
              prompt: DELEGATED,
              subagent_type: via,
              run_in_background: false,
            }),
          ],
        };
      }
      subagentAsked ||= inSubagent;
      return {
        toolCalls: command
          ? [command].flat().map((line) =>
              fakeToolCall('run_shell_command', {
                command: line,
                is_background: false,
              }),
            )
          : [write(file(...target))],
      };
    }, fakeServerHostOptions());
    return rig.runCommand([
      '-p',
      'Create the file.',
      '--output-format',
      'json',
      ...(mode ? ['--approval-mode', mode] : []),
      '--auth-type',
      'openai',
      '--model',
      'fake-model',
      '--openai-base-url',
      server.baseUrl,
      '--openai-api-key',
      'fake-key',
    ]);
  };

  it.each([undefined, 'default', 'plan', 'auto'])(
    'refuses a project write from the main conversation in %s',
    async (mode) => {
      await run(mode, ['src.txt']);
      expect(refusals).toBeGreaterThan(0);
      expect(existsSync(file('src.txt'))).toBe(false);
    },
  );

  // These agents run in auto-edit and yolo under a default-mode session.
  it.each([
    ['default', 'general-purpose'],
    ['auto', 'general-purpose'],
    ['default', 'yolo-agent'],
  ])('refuses a project write in %s from %s', async (mode, agent) => {
    await run(mode, ['src.txt'], agent, { permissions: { allow: ['agent'] } });
    expect(subagentAsked).toBe(true);
    expect(refusals).toBeGreaterThan(0);
    expect(existsSync(file('src.txt'))).toBe(false);
  });

  it.each(['default', 'auto'])(
    'lets the main conversation save memory in %s',
    async (mode) => {
      const target = ['.qwen', 'memory', 'project', 'pnpm.md'];
      await run(mode, target, undefined, {
        memory: { enableManagedAutoMemory: true },
      });
      expect(existsSync(file(...target))).toBe(true);
    },
  );

  it.each(['write_file', 'Edit'])(
    'writes with the allow rule %s',
    async (rule) => {
      await run('default', ['src.txt'], undefined, {
        permissions: { allow: [rule] },
      });
      expect(existsSync(file('src.txt'))).toBe(true);
    },
  );

  it.each([
    ['auto', undefined],
    ['default', 'general-purpose'],
  ])(
    'refuses a write outside a path-scoped allow rule in %s via %s',
    async (mode, agent) => {
      await run(mode, ['src.txt'], agent, {
        permissions: { allow: ['agent', 'write_file(//nowhere/**)'] },
      });
      expect(refusals).toBeGreaterThan(0);
      expect(existsSync(file('src.txt'))).toBe(false);
    },
  );

  describe.skipIf(IS_CONTAINER_SANDBOX)('Shell reads', () => {
    let outside: string;

    beforeEach(() => {
      outside = mkdtempSync(join(tmpdir(), 'qwen-e2e-outside-'));
      writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE CONTENT');
    });

    afterEach(() => removeScratchDir(outside));

    it.each([
      [undefined, 'default'],
      ['plan', 'plan'],
      ['auto-edit', 'auto-edit'],
      ['auto', 'auto'],
    ])(
      'offers Shell without a rule and judges each command (mode: %s)',
      async (mode, reported) => {
        command = [
          'cat .qwen/settings.json',
          `cat ${join(outside, 'secret.txt')}`,
          `node -p "'NODE' + ' RAN'"`,
        ];
        const output = await run(mode, []);
        expect(output).toContain(`"permission_mode":"${reported}"`);
        expect(toolResults).toContain('folderTrust');
        expect(toolResults).not.toContain('OUTSIDE CONTENT');
        expect(toolResults).not.toContain('NODE RAN');
        expect(output).toContain('Done.');
      },
    );

    it.each([
      ['cat FILE', 'Shell(node *)', false],
      ['wc -l < FILE', 'Shell(node *)', false],
      ['cd "OUTSIDE" && cat secret.txt', 'Shell(node *)', false],
      ['node -v && cat FILE', 'Shell(node *)', false],
      ["bash -c 'ls' && cat FILE", 'Shell(node *)', false],
      ['cat FILE', 'Shell(cat *)', true],
    ])('decides about %s with the rule %s', async (template, rule, runs) => {
      command = template
        .replace('FILE', join(outside, 'secret.txt'))
        .replace('OUTSIDE', outside);
      await run('default', [], undefined, { permissions: { allow: [rule] } });
      expect(refusals > 0).toBe(!runs);
      expect(toolResults.includes('OUTSIDE CONTENT')).toBe(runs);
    });

    it('runs a read inside the workspace next to a command with a rule', async () => {
      command = 'node -v 2>&1 | head -1; cat .qwen/settings.json';
      await run('default', [], undefined, {
        permissions: { allow: ['Shell(node *)'] },
      });
      expect(refusals).toBe(0);
      expect(toolResults).toContain('folderTrust');
    });
  });

  describe.skipIf(IS_CONTAINER_SANDBOX)('with a PermissionRequest hook', () => {
    let home: string;
    const answer = (decision?: Record<string, unknown>) => ({
      permissions: { allow: ['agent', 'Shell(touch *)', 'Shell(node *)'] },
      hooks: {
        PermissionRequest: [
          {
            hooks: [
              {
                type: 'command',
                command: `echo '${JSON.stringify(
                  decision ? { hookSpecificOutput: { decision } } : {},
                )}'`,
              },
            ],
          },
        ],
      },
    });

    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), 'qwen-e2e-home-unattended-'));
      vi.stubEnv('QWEN_HOME', home);
    });

    afterEach(() => removeScratchDir(home));

    it.each([
      ['default', undefined, undefined],
      ['default', 'general-purpose', undefined],
      ['default', 'yolo-agent', undefined],
      ['default', undefined, 'touch src.txt'],
      ['default', 'yolo-agent', 'touch src.txt'],
    ])(
      'lets it decide about a write in %s via %s with command %s',
      async (mode, agent, shellCommand) => {
        command = shellCommand;
        await run(mode, ['src.txt'], agent, answer());
        expect(refusals).toBeGreaterThan(0);
        expect(existsSync(file('src.txt'))).toBe(false);
        await server!.close();
        await rig.cleanup();

        refusals = 0;
        await run(mode, ['src.txt'], agent, answer({ behavior: 'allow' }));
        expect(refusals).toBe(0);
        expect(existsSync(file('src.txt'))).toBe(true);
      },
    );

    it.each([
      ['auto', undefined, undefined, REFUSAL],
      ['plan', undefined, undefined, REFUSAL],
      ['plan', 'yolo-agent', undefined, REFUSAL],
      ['plan', undefined, 'touch src.txt', 'Matching deny rule'],
      ['plan', 'yolo-agent', 'touch src.txt', 'Matching deny rule'],
      [
        'plan',
        undefined,
        `node -e "require('fs').writeFileSync('src.txt', '')"`,
        'could not determine whether this shell command is read-only',
      ],
    ])(
      'does not let it approve a write in %s via %s with command %s',
      async (mode, agent, shellCommand, reason) => {
        command = shellCommand;
        refusal = reason;
        await run(mode, ['src.txt'], agent, answer({ behavior: 'allow' }));
        expect(subagentAsked).toBe(agent !== undefined);
        expect(refusals).toBeGreaterThan(0);
        expect(existsSync(file('src.txt'))).toBe(false);
      },
    );
  });
});
